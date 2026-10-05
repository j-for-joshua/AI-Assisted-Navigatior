from flask import Flask, render_template, request, jsonify, redirect, url_for, session
from functools import wraps
from dotenv import load_dotenv
from pathlib import Path
from google import genai
from google.genai import types

import sqlite3
import os
import json
import math
import PyPDF2
import re
import secrets
import time
from datetime import datetime
import uuid

load_dotenv()

ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD")
BOOKING_PASSWORD = os.getenv("BOOKING_PASSWORD")
app = Flask(__name__)
app.config['DATABASE'] = os.path.join(os.path.dirname(__file__), 'instance', 'campus.db')
app.config['SECRET_KEY'] = os.getenv("SECRET_KEY")
app.config['MAX_CONTENT_LENGTH'] = 10 * 1024 * 1024
_gemini_client = genai.Client()

_rate_limits = {}
_RATE_LIMIT_WINDOW = 60
_RATE_LIMITS = {
    "auth": (5, _RATE_LIMIT_WINDOW),
    "chat": (30, _RATE_LIMIT_WINDOW),
    "upload": (10, _RATE_LIMIT_WINDOW),
}


def check_rate_limit(bucket):
    limit, window = _RATE_LIMITS[bucket]
    now = time.monotonic()
    client_key = request.remote_addr or "unknown"
    entries = [stamp for stamp in _rate_limits.get((bucket, client_key), []) if now - stamp < window]
    if len(entries) >= limit:
        _rate_limits[(bucket, client_key)] = entries
        return False
    entries.append(now)
    _rate_limits[(bucket, client_key)] = entries
    return True


def browser_request_is_same_origin():
    """Reject cross-site browser mutations while allowing non-browser API clients."""
    origin = request.headers.get("Origin")
    referer = request.headers.get("Referer")
    if not origin and not referer:
        return True
    expected = request.host_url.rstrip("/")
    return (origin and origin.rstrip("/") == expected) or (referer and referer.startswith(expected + "/"))


@app.before_request
def protect_mutating_requests():
    if request.method not in {"POST", "PUT", "PATCH", "DELETE"}:
        return None
    if not browser_request_is_same_origin():
        return jsonify({"error": "Cross-site request rejected"}), 403
    return None


# ---------------------------------------------------------------------------
# Generate Session ID for Timetable Management
# ---------------------------------------------------------------------------
def get_session_id():
    if 'session_id' not in session:
        session['session_id'] = str(uuid.uuid4())
    return session['session_id']

#----------------------------------------------------------------------------
#Login Page
#----------------------------------------------------------------------------
def admin_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get('admin_authenticated'):
            if request.path.startswith('/api/') and request.method != 'GET':
                return jsonify({"error": "Admin authentication required"}), 401
            return redirect(url_for('admin_login'))
        return f(*args, **kwargs)
    return decorated

def booking_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get('booking_authenticated'):
            return jsonify({"error": "Password required"}), 401
        return f(*args, **kwargs)
    return decorated

# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------
def get_db():
    conn = sqlite3.connect(app.config['DATABASE'])
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    os.makedirs(os.path.dirname(app.config['DATABASE']), exist_ok=True)
    with get_db() as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS buildings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                short_name TEXT,
                category TEXT NOT NULL DEFAULT 'building',
                description TEXT,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                floor_count INTEGER DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS spaces (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                building_id INTEGER REFERENCES buildings(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                short_code TEXT,
                space_type TEXT NOT NULL,  -- 'lecture_hall','theatre','lab','office','library'
                floor INTEGER DEFAULT 0,
                capacity INTEGER,
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS offices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                building_id INTEGER REFERENCES buildings(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                department TEXT,
                floor INTEGER DEFAULT 0,
                contact TEXT,
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS directions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_building_id INTEGER REFERENCES buildings(id) ON DELETE CASCADE,
                to_building_id INTEGER REFERENCES buildings(id) ON DELETE CASCADE,
                instruction TEXT NOT NULL,
                distance_meters REAL,
                walk_minutes REAL,
                landmarks TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
                         
            CREATE TABLE IF NOT EXISTS route_waypoints (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                direction_id INTEGER REFERENCES directions(id) ON DELETE CASCADE,
                sequence INTEGER NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL
            );
                         
            CREATE TABLE IF NOT EXISTS timetables (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                building_id INTEGER REFERENCES buildings(id) ON DELETE CASCADE,
                course_code TEXT NOT NULL,
                day_of_week INTEGER NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT NOT NULL,
                venue TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
                        
             CREATE TABLE IF NOT EXISTS path_nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                node_type TEXT DEFAULT 'junction',
                building_id INTEGER REFERENCES buildings(id) ON DELETE SET NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS path_edges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_node_id INTEGER REFERENCES path_nodes(id) ON DELETE CASCADE,
                to_node_id INTEGER REFERENCES path_nodes(id) ON DELETE CASCADE,
                distance_meters REAL NOT NULL,
                walkable INTEGER DEFAULT 1
            );   
            CREATE TABLE IF NOT EXISTS bookings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                building_id INTEGER REFERENCES buildings(id) ON DELETE CASCADE,
                space_id INTEGER REFERENCES spaces(id) ON DELETE CASCADE,
                booked_by TEXT,
                purpose TEXT,
                date TEXT NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT NOT NULL,
                contact TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );         
        """)
        db.commit()
        db.execute("""
            DELETE FROM path_edges 
            WHERE from_node_id NOT IN (SELECT id FROM path_nodes)
               OR to_node_id   NOT IN (SELECT id FROM path_nodes)
        """)

client = genai.Client()

# ---------------------------------------------------------------------------
# AI Chat helpers
# ---------------------------------------------------------------------------
def get_compressed_context(buildings, offices, spaces, routes):
    lines = ["CAMPUS: Moses Orshio Adasu University, Makurdi, Nigeria\n"]
    
    lines.append("BUILDINGS:")
    for b in buildings:
        lines.append(f"- {b['name']} ({b.get('short_name','')}) | {b['category']} | {b['floor_count']} floors | {b['latitude']:.4f},{b['longitude']:.4f} | {(b.get('description','') or '')[:80]}")
    
    lines.append("\nOFFICES:")
    for o in offices:
        lines.append(f"- {o['name']} | {o.get('department','')} | {o.get('building_name','')} Floor {o.get('floor',1)} | {o.get('contact','')}")
    
    lines.append("\nSPACES:")
    for s in spaces:
        lines.append(f"- {s['name']} ({s.get('short_code','')}) | {s['space_type']} | {s.get('building_name','')} Floor {s.get('floor',0)} | Cap:{s.get('capacity','?')}")
    
    lines.append("\nROUTES:")
    for r in routes:
        lines.append(f"- {r.get('from_name','')} → {r.get('to_name','')} | {r.get('walk_minutes',0)}min | {r.get('instruction','')[:60]}")
    
    return "\n".join(lines)

# ---------------------------------------------------------------------------
# Timetable Management
# ---------------------------------------------------------------------------
def extract_text_from_pdf(pdf_file):
    try:
        pdf_reader = PyPDF2.PdfReader(pdf_file)
        text = ""
        for page in pdf_reader.pages:
            extracted = page.extract_text()
            if extracted:
                text += extracted + "\n"
        return text.strip()
    except Exception as e:
        print(f"PDF extraction error: {e}")
        return None


def parse_timetable_text(text):
    try:
        prompt = f"""Parse this university timetable and return ONLY valid JSON with no extra text:
{{
  "courses": [
    {{
      "course_code": "CMP 401",
      "day": "Monday",
      "start_time": "09:00",
      "end_time": "11:00",
      "venue": "CSC Theatre"
    }}
  ]
}}

Days must be: Monday, Tuesday, Wednesday, Thursday, Friday, Saturday
Times in 24-hour format HH:MM
If a field is not visible use null

TIMETABLE TEXT:
{text[:8000]}
"""
        gemini_client = _gemini_client
        response = gemini_client.models.generate_content(
            model="gemini-3.5-flash",
            contents=prompt,
        )
        if response and response.text:
            raw = response.text.strip()
            if raw.startswith("```"):
                raw = raw.split("```", 2)[1].strip()
                if raw.lower().startswith("json"):
                    raw = raw[4:].strip()
            parsed = json.loads(raw)
            if not isinstance(parsed, dict) or not isinstance(parsed.get("courses"), list):
                return None
            return parsed
        return None
    except Exception as e:
        print(f"Parse error: {e}")
        return None


def get_building_id_from_venue(venue_name, db):
    if not venue_name:
        return None
    venue_lower = venue_name.lower()

    buildings = db.execute("SELECT * FROM buildings").fetchall()
    for b in buildings:
        if b['name'].lower() in venue_lower or (b['short_name'] and b['short_name'].lower() in venue_lower):
            return b['id']

    spaces = db.execute("SELECT * FROM spaces").fetchall()
    for s in spaces:
        if s['name'].lower() in venue_lower or (s['short_code'] and s['short_code'].lower() in venue_lower):
            return s['building_id']

    return None


def calculate_energy_between_classes(db, session_id):
    """Calculate energy spent and steps between consecutive classes."""
    timetables = db.execute("""
        SELECT * FROM timetables 
        WHERE session_id = ? 
        ORDER BY day_of_week, start_time
    """, (session_id,)).fetchall()
    
    if not timetables:
        return []
    
    insights = []
    
    for i in range(len(timetables) - 1):
        current = dict(timetables[i])
        next_class = dict(timetables[i + 1])
        
        # If different days, skip
        if current['day_of_week'] != next_class['day_of_week']:
            continue
        
        # Parse times
        curr_end = datetime.strptime(current['end_time'], '%H:%M')
        next_start = datetime.strptime(next_class['start_time'], '%H:%M')
        time_gap = (next_start - curr_end).total_seconds() / 60  # minutes
        
        # Get building coordinates
        curr_building = db.execute("SELECT latitude, longitude FROM buildings WHERE id = ?", (current['building_id'],)).fetchone() if current['building_id'] else None
        next_building = db.execute("SELECT latitude, longitude FROM buildings WHERE id = ?", (next_class['building_id'],)).fetchone() if next_class['building_id'] else None
        
        distance_km = 0
        if curr_building and next_building:
            # Haversine formula
            from math import radians, sin, cos, sqrt, atan2
            lat1, lon1 = radians(curr_building['latitude']), radians(curr_building['longitude'])
            lat2, lon2 = radians(next_building['latitude']), radians(next_building['longitude'])
            dlat, dlon = lat2 - lat1, lon2 - lon1
            a = sin(dlat/2)**2 + cos(lat1)*cos(lat2)*sin(dlon/2)**2
            distance_km = 6371 * 2 * atan2(sqrt(a), sqrt(1-a))
        
        steps = int(distance_km * 1312)  # 1 km ≈ 1312 steps
        calories = steps * 0.04  # rough estimate
        
        insight = {
            'from': current['course_code'],
            'to': next_class['course_code'],
            'time_gap_minutes': int(time_gap),
            'distance_meters': int(distance_km * 1000),
            'estimated_steps': steps,
            'estimated_calories': round(calories, 1),
            'tight': time_gap < 15,  # Flag if less than 15 minutes
            'day': ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][current['day_of_week']]
        }
        insights.append(insight)
    
    return insights


@app.route("/api/timetable/upload", methods=["POST"])
def upload_timetable():
    if not check_rate_limit("upload"):
        return jsonify({"success": False, "error": "Too many uploads. Please try again later."}), 429
    session_id = get_session_id()
    db = get_db()

    try:
        text = None

        if 'pdf' in request.files:
            pdf_file = request.files['pdf']
            if pdf_file.filename:
                text = extract_text_from_pdf(pdf_file)
                if not text:
                    return jsonify({
                        "success": False,
                        "error": "Could not extract text from PDF. Please ensure it is a text-based PDF, not a scanned image."
                    }), 400

        elif 'text' in request.form:
            text = request.form.get('text', '').strip()

        if not text:
            return jsonify({
                "success": False,
                "error": "Please upload a text-based PDF or paste your timetable as text."
            }), 400

        schedule = parse_timetable_text(text)

        if not schedule or 'courses' not in schedule:
            return jsonify({
                "success": False,
                "error": "Could not parse timetable. Try pasting it as plain text instead."
            }), 400
        
        # Clear old timetables for this session
        db.execute("DELETE FROM timetables WHERE session_id = ?", (session_id,))
        
        # Store in database
        days_map = {'monday': 0, 'tuesday': 1, 'wednesday': 2, 'thursday': 3, 'friday': 4, 'saturday': 5}

        skipped_courses = []
        for course in schedule['courses']:
            course_code = course.get('course_code') or ''
            start_time = course.get('start_time') or ''
            end_time = course.get('end_time') or ''
            day_raw = (course.get('day') or '').strip().lower()

            if not course_code or not start_time or not end_time or day_raw not in days_map:
                skipped_courses.append(course)
                continue

            day_num = days_map[day_raw]
            building_id = get_building_id_from_venue(course.get('venue', ''), db)

            db.execute("""
                INSERT INTO timetables 
                (session_id, building_id, course_code, day_of_week, start_time, end_time, venue)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (
                session_id, building_id, course_code, day_num, start_time, end_time,
                course.get('venue') or ''
            ))
        
        db.commit()
        
        # Calculate energy insights
        insights = calculate_energy_between_classes(db, session_id)
        db.close()
        
        return jsonify({
            "success": True,
            "courses_extracted": len(schedule['courses']) - len(skipped_courses),
            "courses_skipped": len(skipped_courses),
            "skipped_courses": skipped_courses,
            "courses": schedule['courses'],
            "energy_insights": insights,
            "message": (
                f"Extracted {len(schedule['courses']) - len(skipped_courses)} courses"
                + (f" ({len(skipped_courses)} couldn't be parsed)" if skipped_courses else "")
            )
        })
    
    except Exception as e:
        db.close()
        print(f"Upload error: {str(e)}")
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@app.route("/api/timetable/get", methods=["GET"])
def get_user_timetable():
    """Retrieve user's stored timetable and energy insights."""
    session_id = get_session_id()
    db = get_db()
    
    try:
        timetables = db.execute("""
            SELECT * FROM timetables 
            WHERE session_id = ?
            ORDER BY day_of_week, start_time
        """, (session_id,)).fetchall()
        
        if not timetables:
            db.close()
            return jsonify({"courses": [], "insights": []})
        
        courses = [dict(t) for t in timetables]
        insights = calculate_energy_between_classes(db, session_id)
        
        db.close()
        
        return jsonify({
            "courses": courses,
            "insights": insights
        })
    
    except Exception as e:
        db.close()
        print(f"Get timetable error: {str(e)}")
        return jsonify({"error": str(e)}), 500

# ---------------------------------------------------------------------------
# Chat Routes
# ---------------------------------------------------------------------------
@app.route("/api/chat", methods=["POST"])
def chat():
    if not check_rate_limit("chat"):
        return jsonify({"error": "Too many requests. Please try again later."}), 429
    find_nearby_declaration = types.FunctionDeclaration(
        name="find_nearby_spaces",
        description="Find campus buildings or spaces near a given location, within a radius",
        parameters=types.Schema(
            type="OBJECT",
            properties={
                "lat": types.Schema(type="NUMBER", description="User latitude"),
                "lng": types.Schema(type="NUMBER", description="User longitude"),
                "radius": types.Schema(type="NUMBER", description="Search radius in meters, default 300"),
            },
            required=["lat", "lng"]
        )
    )
    tools = types.Tool(function_declarations=[find_nearby_declaration])
    try:
        data = request.get_json()
        if not data:
            return jsonify({"error": "No data received"}), 400
            
        query = (data.get("query") or "").strip()
        history = data.get("history", [])
        lat = data.get("lat")
        lng = data.get("lng")
        weather = data.get("weather", "").strip()
        
        if not query:
            return jsonify({"error": "Empty query"}), 400

        db = get_db()
        try:
            context_text = get_cached_context()
        except Exception as db_err:
            db.close()
            print(f"DB error: {db_err}")
            return jsonify({"error": f"Database error: {str(db_err)}"}), 500
        finally:
            db.close()

        system_prompt = f"""You are the MOAUM Navigator assistant for Moses Orshio Adasu University (MOAUM), Makurdi, Benue State, Nigeria.
You help students, staff and visitors find buildings, offices, spaces and walking routes on campus.

You are a friendly campus assistant.

Rules:
- Respond like a helpful student, not a formal document.
- Use contractions (it's, here's, you'll).
- Keep responses under 80 words unless more detail is requested.
- Avoid bullet points unless listing multiple items.
- Don't repeat database field names like "Department:" or "Contact Number:".
- Sound conversational and natural.
- If giving a phone number, suggest calling ahead if appropriate.
- If information might change, mention that politely.
- You have access to weather forecasts mention them in the reply if asked or temperature is above average.
- prompt users to use get directions feature on the map if they ask how to get somewhere.
-IMPORTANT — venues are often abbreviated (e.g. "MCLT", "TLT A", "AUD I", "CHM LT").
If the document includes a legend or key explaining these abbreviations (often near
the end, e.g. "MCLT - Mathematics/Computer Science Lecture Theatre"), use it to
expand each venue into its full name in the "venue" field. If a time slot contains
multiple courses for different levels, extract each as a separate entry.
-In timetables, venues and courses are usually always in one cell, separated by a dash "-" or an em-dash "—" (e.g., CMP 468 - MCLT) MCLT  is the venue and CMP 468 is the course code (remember this for parsing and day planning)
{context_text}
"""
        if lat is not None and lng is not None:
            system_prompt += f"\n\nUSER'S CURRENT LOCATION: latitude {lat}, longitude {lng}. Use these exact coordinates when calling find_nearby_spaces if the user asks what's near them."
        if weather:
            system_prompt += f"\n\nCURRENT WEATHER IN MAKURDI: {weather}"

        contents = []
        for msg in history[-6:]:
            role = "user" if msg.get("role") == "user" else "model"
            contents.append(types.Content(role=role, parts=[types.Part(text=msg.get("text", ""))]))
        contents.append(types.Content(role="user", parts=[types.Part(text=query)]))

        try:
            gemini_client = _gemini_client
            response = gemini_client.models.generate_content(
                model="gemini-3.5-flash",
                config=types.GenerateContentConfig(
                    system_instruction=system_prompt,
                    tools=[tools],
                    thinking_config=types.ThinkingConfig(thinking_level="low")
                ),
                contents=contents,
            )

            part = response.candidates[0].content.parts[0]
            if part.function_call:
                fn_name = part.function_call.name
                fn_args = dict(part.function_call.args)

                if fn_name == "find_nearby_spaces":
                    db = get_db()
                    result_data = find_nearby_spaces(db, **fn_args)
                    db.close()

                contents.append(response.candidates[0].content)
                contents.append(types.Content(
                    role="user",
                    parts=[types.Part.from_function_response(
                        name=fn_name,
                        response={"result": result_data}
                    )]
                ))

                response = gemini_client.models.generate_content(
                    model="gemini-3.5-flash",
                    config=types.GenerateContentConfig(
                        system_instruction=system_prompt,
                        tools=[tools],
                        thinking_config=types.ThinkingConfig(thinking_level="low")
                    ),
                    contents=contents,
                )

            response_text = response.text.strip()
        except Exception as gemini_err:
            print(f"Gemini error: {gemini_err}")
            db = get_db()
            buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
            offices   = [dict(o) for o in db.execute("SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id=b.id").fetchall()]
            spaces    = [dict(s) for s in db.execute("SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id").fetchall()]
            db.close()
            fallback_response, building_ids = fallback_chatbot(query, buildings, offices, spaces)
            matched_building = next((b for b in buildings if b["id"] in building_ids), None) if building_ids else None
            return jsonify({
                "response": fallback_response + " *(Offline mode — AI temporarily unavailable)*",
                "matched_building": matched_building,
                "redirect": matched_building is not None,
                "map_url": url_for("map_view", highlight=matched_building["id"]) if matched_building else None,
                "fallback": True
            })

        matched_building = None
        db = get_db()
        buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
        for b in buildings:
            if b["name"].lower() in response_text.lower():
                matched_building = b
                break

        return jsonify({
            "response": response_text,
            "matched_building": matched_building,
            "redirect": matched_building is not None,
            "map_url": url_for("map_view", highlight=matched_building["id"]) if matched_building else None,
        })

    except Exception as e:
        import traceback
        print(f"Chat route error: {traceback.format_exc()}")
        return jsonify({
            "response": "Something went wrong. Please try again.",
            "building": None,
            "redirect": False,
            "map_url": None,
            "error_detail": str(e)
        }), 500

_campus_context_cache = None
_campus_context_dirty = True  # set True whenever buildings/offices/spaces change

def get_cached_context():
    global _campus_context_cache, _campus_context_dirty
    if _campus_context_dirty or _campus_context_cache is None:
        db = get_db()
        buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
        offices   = [dict(o) for o in db.execute("SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id=b.id").fetchall()]
        spaces    = [dict(s) for s in db.execute("SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id").fetchall()]
        routes    = [dict(r) for r in db.execute("SELECT d.*, f.name as from_name, t.name as to_name FROM directions d JOIN buildings f ON f.id=d.from_building_id JOIN buildings t ON t.id=d.to_building_id").fetchall()]
        db.close()
        _campus_context_cache = get_compressed_context(buildings, offices, spaces, routes)
        _campus_context_dirty = False
    return _campus_context_cache

def fallback_chatbot(query, buildings, offices, spaces):
    """
    Keyword-based fallback when Gemini is unavailable.
    Handles the most common query types.
    """
    q = query.lower()
    results = []
    
    # Building lookup
    for b in buildings:
        if b["name"].lower() in q or (b.get("short_name") or "").lower() in q:
            results.append({
                "type": "building",
                "name": b["name"],
                "category": b["category"],
                "description": b.get("description", ""),
                "floors": b["floor_count"],
                "coords": f"{b['latitude']:.4f}, {b['longitude']:.4f}",
                "id": b["id"]
            })
    
    # Office lookup
    for o in offices:
        if o["name"].lower() in q or (o.get("department") or "").lower() in q:
            results.append({
                "type": "office",
                "name": o["name"],
                "department": o.get("department", ""),
                "building": o.get("building_name", ""),
                "floor": o.get("floor", 1),
                "contact": o.get("contact", ""),
                "id": o.get("building_id")
            })
    
    # Space lookup
    for s in spaces:
        if s["name"].lower() in q or s["space_type"].replace("_", " ") in q:
            results.append({
                "type": "space",
                "name": s["name"],
                "space_type": s["space_type"],
                "building": s.get("building_name", ""),
                "floor": s.get("floor", 0),
                "capacity": s.get("capacity"),
                "id": s.get("building_id")
            })
    
    # Intent detection
    wants_directions = any(w in q for w in ["where", "how do i get", "directions", "find", "locate", "go to"])
    wants_hall = any(w in q for w in ["hall", "lecture", "study", "free room", "available"])
    wants_office = any(w in q for w in ["office", "department", "hod", "dean", "contact"])
    
    if not results:
        # Generic helpful response
        if wants_hall:
            halls = [s for s in spaces if s["space_type"] in ("lecture_hall", "theatre", "hall", "library")][:3]
            if halls:
                names = ", ".join(f"{h['name']} in {h.get('building_name','')}" for h in halls)
                return f"Here are some study/lecture spaces on campus: {names}. Use the map to find them.", [h.get("building_id") for h in halls]
        return "I couldn't find specific information for that query. Try searching by building name or department, or check the map directly.", []
    
    # Build response from results
    if len(results) == 1:
        r = results[0]
        if r["type"] == "building":
            response = f"{r['name']} is a {r['category']} building with {r['floors']} floor(s). {r['description']}"
            if wants_directions:
                response += " You can get directions to it using the directions panel."
        elif r["type"] == "office":
            response = f"{r['name']}"
            if r["department"]: response += f" ({r['department']})"
            response += f" is located in {r['building']}, Floor {r['floor']}."
            if r["contact"]: response += f" Contact: {r['contact']}."
        elif r["type"] == "space":
            response = f"{r['name']} is a {r['space_type'].replace('_',' ')} in {r['building']}, Floor {r['floor']}."
            if r["capacity"]: response += f" Capacity: {r['capacity']}."
    else:
        names = ", ".join(r["name"] for r in results[:4])
        response = f"I found {len(results)} result(s): {names}. Tap on the map markers to see more details."
    
    building_ids = list(set(r["id"] for r in results if r.get("id")))
    return response, building_ids

# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/map")
def map_view():
    db = get_db()
    buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
    db.close()
    highlight_id = request.args.get("highlight", type=int)
    return render_template("map.html", buildings=buildings, highlight_id=highlight_id)

@app.route("/admin/login", methods=["GET", "POST"])
def admin_login():
    if session.get('admin_authenticated'):
        return redirect(url_for('admin'))
    error = None
    if request.method == "POST":
        if not check_rate_limit("auth"):
            return render_template("admin_login.html", error="Too many login attempts. Please try again later."), 429
        password = request.form.get("password", "")
        if ADMIN_PASSWORD and secrets.compare_digest(password, ADMIN_PASSWORD):
            session['admin_authenticated'] = True
            return redirect(url_for('admin'))
        error = "Incorrect password. Please try again."
    return render_template("admin_login.html", error=error)

@app.route("/admin/logout", methods=["POST", "GET"])
def admin_logout():
    session.pop('admin_authenticated', None)
    return redirect(url_for('admin_login'))

@app.route("/admin")
@admin_required
def admin():
    db = get_db()
    buildings = [dict(b) for b in db.execute("SELECT * FROM buildings ORDER BY name").fetchall()]
    db.close()
    return render_template("admin.html", buildings=buildings)

@app.route("/api/buildings", methods=["GET"])
def api_buildings():
    db = get_db()
    buildings = [dict(b) for b in db.execute("SELECT * FROM buildings ORDER BY name").fetchall()]
    db.close()
    return jsonify(buildings)


@app.route("/api/buildings", methods=["POST"])
@admin_required
def api_add_building():
    data = request.get_json()
    required = ["name", "latitude", "longitude"]
    if not all(k in data for k in required):
        return jsonify({"error": "name, latitude and longitude are required"}), 400
    try:
        db = get_db()
        cur = db.execute(
            "INSERT INTO buildings (name,short_name,category,description,latitude,longitude,floor_count) VALUES (?,?,?,?,?,?,?)",
            (
                data["name"],
                data.get("short_name", ""),
                data.get("category", "building"),
                data.get("description", ""),
                float(data["latitude"]),
                float(data["longitude"]),
                int(data.get("floor_count", 1)),
            ),
        )
        db.commit()
        new_id = cur.lastrowid
        building = dict(db.execute("SELECT * FROM buildings WHERE id=?", (new_id,)).fetchone())
        db.close()
        return jsonify(building), 201
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/buildings/<int:bid>", methods=["PUT"])
@admin_required
def api_update_building(bid):
    data = request.get_json()
    db = get_db()
    existing = db.execute("SELECT * FROM buildings WHERE id=?", (bid,)).fetchone()
    if not existing:
        db.close()
        return jsonify({"error": "Not found"}), 404
    fields = ["name", "short_name", "category", "description", "latitude", "longitude", "floor_count"]
    updates = {f: data[f] for f in fields if f in data}
    if updates:
        set_clause = ", ".join(f"{k}=?" for k in updates)
        db.execute(f"UPDATE buildings SET {set_clause} WHERE id=?", (*updates.values(), bid))
        db.commit()
    building = dict(db.execute("SELECT * FROM buildings WHERE id=?", (bid,)).fetchone())
    db.close()
    return jsonify(building)


@app.route("/api/buildings/<int:bid>", methods=["DELETE"])
@admin_required
def api_delete_building(bid):
    db = get_db()
    db.execute("DELETE FROM buildings WHERE id=?", (bid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})


@app.route("/api/directions", methods=["GET"])
def api_directions():
    from_id = request.args.get("from", type=int)
    to_id   = request.args.get("to",   type=int)
    if not from_id or not to_id:
        return jsonify({"error": "Provide from and to building IDs"}), 400

    db  = get_db()
    frm = db.execute("SELECT * FROM buildings WHERE id=?", (from_id,)).fetchone()
    to  = db.execute("SELECT * FROM buildings WHERE id=?", (to_id,)).fetchone()

    if not frm or not to:
        db.close()
        return jsonify({"error": "Building not found"}), 404

    # ── Try A* first ──────────────────────────────────────────
    # If nodes have been mapped for both buildings, use the smart path\
    try:
        result = astar(db, from_id, to_id)
    except Exception as e:
        print(f"A* error: {e}")
        result = None

    if result:
        db.close()
        return jsonify({
            "from":             dict(frm),
            "to":               dict(to),
            "waypoints":        result["waypoints"],
            "distance_meters":  result["distance_meters"],
            "walk_minutes":     result["walk_minutes"],
            "instruction":      f"Follow the highlighted path from {frm['name']} to {to['name']}.",
            "landmarks":        None,
            "method":           "astar"  # so frontend knows it's a real path
        })

    # ── Fallback — straight line ───────────────────────────────
    # Used when no path nodes are mapped yet
    lat1, lon1 = math.radians(frm["latitude"]), math.radians(frm["longitude"])
    lat2, lon2 = math.radians(to["latitude"]),  math.radians(to["longitude"])
    dlat, dlon = lat2-lat1, lon2-lon1
    a = math.sin(dlat/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(dlon/2)**2
    distance_m = round(6371000 * 2 * math.asin(math.sqrt(a)))
    walk_min   = round(distance_m / 80)
    steps = round(distance_m * 1.4)
    

    db.close()
    return jsonify({
        "from":            dict(frm),
        "to":              dict(to),
        "waypoints":       [],
        "distance_meters": distance_m,
        "walk_minutes":    walk_min,
        "instruction":     f"No mapped path found, use the sraight line as a guide. Head from {frm['name']} toward {to['name']}. Approximately {distance_m}m, {walk_min} minute walk.",
        "landmarks":       None,
        "method":          "straight_line"
    })


def chain_stops(db, stops):
    segments = []
    total_distance = 0
    total_minutes = 0
    all_waypoints = []
    
    for i in range(len(stops) - 1):
        result = astar(db, stops[i], stops[i+1])
        from_b = db.execute("SELECT * FROM buildings WHERE id=?", (stops[i],)).fetchone()
        to_b   = db.execute("SELECT * FROM buildings WHERE id=?", (stops[i+1],)).fetchone()
        
        if result:
            segments.append({
                "from": dict(from_b),
                "to":   dict(to_b),
                "waypoints": result["waypoints"],
                "distance_meters": result["distance_meters"],
                "walk_minutes": result["walk_minutes"],
                "method": "astar"
            })
            all_waypoints.extend(result["waypoints"])
            total_distance += result["distance_meters"]
            total_minutes  += result["walk_minutes"]
        else:
            # straight line fallback
            lat1 = math.radians(from_b["latitude"])
            lon1 = math.radians(from_b["longitude"])
            lat2 = math.radians(to_b["latitude"])
            lon2 = math.radians(to_b["longitude"])
            dlat, dlon = lat2-lat1, lon2-lon1
            a = math.sin(dlat/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(dlon/2)**2
            dist = round(6371000 * 2 * math.asin(math.sqrt(a)))
            mins = round(dist / 80)
            segments.append({
                "from": dict(from_b),
                "to":   dict(to_b),
                "waypoints": [
                    {"lat": from_b["latitude"], "lng": from_b["longitude"]},
                    {"lat": to_b["latitude"],   "lng": to_b["longitude"]}
                ],
                "distance_meters": dist,
                "walk_minutes": mins,
                "method": "straight_line"
            })
            total_distance += dist
            total_minutes  += mins

    return {
        "segments": segments,
        "total_distance_meters": total_distance,
        "total_walk_minutes": total_minutes,
        "all_waypoints": all_waypoints
    }

@app.route("/api/routes/multistop", methods=["POST"])
def multistop_route():
    data = request.get_json()
    stops = data.get("stops", [])  # list of building IDs in order
    if len(stops) < 2:
        return jsonify({"error": "Need at least 2 stops"}), 400
    db = get_db()
    result = chain_stops(db, stops)
    db.close()
    return jsonify(result)

@app.route("/api/routes/plan-day", methods=["GET"])
def plan_my_day():
    session_id = get_session_id()
    day = request.args.get("day", type=int)
    if day is None:
        day = datetime.now().weekday()

    db = get_db()
    try:
        classes = db.execute("""
            SELECT * FROM timetables
            WHERE session_id = ? AND day_of_week = ?
            ORDER BY start_time
        """, (session_id, day)).fetchall()

        if not classes:
            db.close()
            return jsonify({
                "day": day, "stops": [], "skipped": [], "route": None,
                "nearby_per_stop": [], "breaks": [],
                "total_steps": 0, "total_calories": 0,
                "message": "No classes found for that day."
            })

        resolved_classes = []
        stop_ids = []
        skipped = []

        for c in classes:
            c = dict(c)
            building_id = c["building_id"]

            if building_id is None:
                skipped.append({"course_code": c["course_code"], "venue": c.get("venue", "")})
                continue

            resolved_classes.append(c)
            if not stop_ids or stop_ids[-1] != building_id:
                stop_ids.append(building_id)

        distinct_buildings = len(set(stop_ids))

        if len(stop_ids) < 2:
            if not resolved_classes:
                message = "Couldn't match any of today's venues to a known location. An admin may need to add them."
            elif distinct_buildings <= 1 and len(resolved_classes) == 1:
                message = "Just one class today — nothing to build a route for."
            elif distinct_buildings <= 1:
                b = db.execute("SELECT name FROM buildings WHERE id=?", (stop_ids[0],)).fetchone()
                building_name = b["name"] if b else "the same building"
                message = f"All {len(resolved_classes)} of today's classes are in {building_name} — no walking route needed."
            else:
                message = "Not enough distinct locations today to build a route."

            db.close()
            return jsonify({
                "day": day, "stops": resolved_classes, "skipped": skipped, "route": None,
                "nearby_per_stop": [], "breaks": [],
                "total_steps": 0, "total_calories": 0,
                "message": message
            })

        route = chain_stops(db, stop_ids)

        nearby_per_stop = []
        nearby_by_building = {}
        for bid in stop_ids:
            b = db.execute("SELECT * FROM buildings WHERE id=?", (bid,)).fetchone()
            if not b:
                continue
            facilities = find_nearby_spaces(db, b["latitude"], b["longitude"], radius=300)
            entry = {"building_id": bid, "building_name": b["name"], "facilities": facilities}
            nearby_per_stop.append(entry)
            nearby_by_building[bid] = entry

        # ── Break detection: gaps of 60+ minutes between consecutive stops ──
        breaks = []
        for i in range(len(resolved_classes) - 1):
            current = resolved_classes[i]
            nxt = resolved_classes[i + 1]
            try:
                curr_end = datetime.strptime(current["end_time"], "%H:%M")
                next_start = datetime.strptime(nxt["start_time"], "%H:%M")
                gap_minutes = int((next_start - curr_end).total_seconds() / 60)
            except (ValueError, TypeError):
                continue

            if gap_minutes >= 60:
                nearby_entry = nearby_by_building.get(current["building_id"])
                nearest_facility = None
                if nearby_entry and nearby_entry["facilities"]:
                    nearest_facility = nearby_entry["facilities"][0]

                breaks.append({
                    "after_course": current["course_code"],
                    "gap_minutes": gap_minutes,
                    "building_id": current["building_id"],
                    "building_name": nearby_entry["building_name"] if nearby_entry else None,
                    "nearest_facility": nearest_facility
                })

        total_steps = round(route["total_distance_meters"] / 0.762)
        total_calories = round(total_steps * 0.04)

        db.close()
        return jsonify({
            "day": day,
            "stops": resolved_classes,
            "skipped": skipped,
            "route": route,
            "nearby_per_stop": nearby_per_stop,
            "breaks": breaks,
            "total_steps": total_steps,
            "total_calories": total_calories
        })

    except Exception as e:
        db.close()
        print(f"Plan-day error: {e}")
        return jsonify({"error": str(e)}), 500

@app.route("/api/spaces/nearby", methods=["GET"])
def spaces_nearby_route():
    lat  = request.args.get("lat", type=float)
    lng  = request.args.get("lng", type=float)
    type_filter = request.args.get("type", "")  # lecture_hall, lab, library etc
    
    if lat is None or lng is None:
        return jsonify({"error": "lat and lng required"}), 400
    
    db = get_db()
    query = """
        SELECT s.*, b.name as building_name, b.latitude, b.longitude
        FROM spaces s JOIN buildings b ON b.id = s.building_id
    """
    if type_filter:
        spaces = [dict(s) for s in db.execute(query + " WHERE s.space_type=?", (type_filter,)).fetchall()]
    else:
        spaces = [dict(s) for s in db.execute(query).fetchall()]
    db.close()
    
    for s in spaces:
        dlat = math.radians(s["latitude"] - lat)
        dlng = math.radians(s["longitude"] - lng)
        a = math.sin(dlat/2)**2 + math.cos(math.radians(lat)) * math.cos(math.radians(s["latitude"])) * math.sin(dlng/2)**2
        s["distance_meters"] = round(6371000 * 2 * math.asin(math.sqrt(a)))
    
    spaces.sort(key=lambda x: x["distance_meters"])
    return jsonify(spaces[:10])  # nearest 10

def find_nearby_spaces(db, lat, lng, radius=300, type_filter=""):
    query = """
        SELECT s.*, b.name as building_name, b.latitude, b.longitude
        FROM spaces s JOIN buildings b ON b.id = s.building_id
    """
    if type_filter:
        spaces = [dict(s) for s in db.execute(query + " WHERE s.space_type=?", (type_filter,)).fetchall()]
    else:
        spaces = [dict(s) for s in db.execute(query).fetchall()]

    for s in spaces:
        dlat = math.radians(s["latitude"] - lat)
        dlng = math.radians(s["longitude"] - lng)
        a = math.sin(dlat/2)**2 + math.cos(math.radians(lat)) * math.cos(math.radians(s["latitude"])) * math.sin(dlng/2)**2
        s["distance_meters"] = round(6371000 * 2 * math.asin(math.sqrt(a)))

    nearby = [s for s in spaces if s["distance_meters"] <= radius]
    nearby.sort(key=lambda x: x["distance_meters"])
    return nearby

@app.route("/api/spaces", methods=["GET"])
def api_spaces():
    building_id = request.args.get("building_id", type=int)
    db = get_db()
    if building_id:
        spaces = [dict(s) for s in db.execute(
            "SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id WHERE s.building_id=?",
            (building_id,)
        ).fetchall()]
    else:
        spaces = [dict(s) for s in db.execute(
            "SELECT s.*, b.name as building_name FROM spaces s JOIN buildings b ON b.id=s.building_id"
        ).fetchall()]
    db.close()
    return jsonify(spaces)


@app.route("/api/offices", methods=["GET"])
def api_offices():
    building_id = request.args.get("building_id", type=int)
    db = get_db()
    if building_id:
        offices = [dict(o) for o in db.execute(
            "SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id = b.id WHERE o.building_id=?",
            (building_id,)
        ).fetchall()]
    else:
        offices = [dict(o) for o in db.execute(
            "SELECT o.*, b.name as building_name FROM offices o JOIN buildings b ON b.id=o.building_id"
        ).fetchall()]
    db.close()
    return jsonify(offices)

@app.route("/api/routes", methods=["GET"])
def api_get_routes():
    db = get_db()
    routes = [dict(r) for r in db.execute("""
        SELECT d.*, 
               f.name as from_name, 
               t.name as to_name
        FROM directions d
        JOIN buildings f ON f.id = d.from_building_id
        JOIN buildings t ON t.id = d.to_building_id
    """).fetchall()]
    for route in routes:
        route['waypoints'] = [dict(w) for w in db.execute("""
            SELECT * FROM route_waypoints 
            WHERE direction_id = ? 
            ORDER BY sequence
        """, (route['id'],)).fetchall()]
    db.close()
    return jsonify(routes)


@app.route("/api/routes", methods=["POST"])
@admin_required
def api_add_route():
    data = request.get_json()
    required = ["from_building_id", "to_building_id", "waypoints"]
    if not all(k in data for k in required):
        return jsonify({"error": "from_building_id, to_building_id and waypoints are required"}), 400
    try:
        db = get_db()
        # Delete existing route between same buildings if any
        existing = db.execute("""
            SELECT id FROM directions 
            WHERE from_building_id=? AND to_building_id=?
        """, (data["from_building_id"], data["to_building_id"])).fetchone()
        if existing:
            db.execute("DELETE FROM directions WHERE id=?", (existing["id"],))

        cur = db.execute("""
            INSERT INTO directions 
                (from_building_id, to_building_id, instruction, distance_meters, walk_minutes, landmarks)
            VALUES (?,?,?,?,?,?)
        """, (
            data["from_building_id"],
            data["to_building_id"],
            data.get("instruction", "Follow the marked footpath."),
            data.get("distance_meters", 0),
            data.get("walk_minutes", 0),
            data.get("landmarks", ""),
        ))
        direction_id = cur.lastrowid

        for i, wp in enumerate(data["waypoints"]):
            db.execute("""
                INSERT INTO route_waypoints (direction_id, sequence, latitude, longitude)
                VALUES (?,?,?,?)
            """, (direction_id, i, wp["lat"], wp["lng"]))

        db.commit()
        db.close()
        return jsonify({"success": True, "id": direction_id}), 201
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/routes/<int:rid>", methods=["DELETE"])
@admin_required
def api_delete_route(rid):
    db = get_db()
    db.execute("DELETE FROM directions WHERE id=?", (rid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})

# ---------------------------------------------------------------------------
# Offices — POST / PUT / DELETE
# ---------------------------------------------------------------------------

@app.route("/api/offices", methods=["POST"])
@admin_required
def api_add_office():
    data = request.get_json()
    if not data.get("building_id") or not data.get("name"):
        return jsonify({"error": "building_id and name are required"}), 400
    try:
        db = get_db()
        cur = db.execute(
            "INSERT INTO offices (building_id,name,department,floor,contact,description) VALUES (?,?,?,?,?,?)",
            (
                int(data["building_id"]),
                data["name"],
                data.get("department", ""),
                int(data.get("floor", 1)),
                data.get("contact", ""),
                data.get("description", ""),
            ),
        )
        db.commit()
        office = dict(db.execute("SELECT o.*, b.name as building_name FROM offices o JOIN buildings b ON b.id=o.building_id WHERE o.id=?", (cur.lastrowid,)).fetchone())
        db.close()
        return jsonify(office), 201
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/offices/<int:oid>", methods=["PUT"])
@admin_required
def api_update_office(oid):
    data = request.get_json()
    db = get_db()
    existing = db.execute("SELECT * FROM offices WHERE id=?", (oid,)).fetchone()
    if not existing:
        db.close()
        return jsonify({"error": "Not found"}), 404
    fields  = ["building_id", "name", "short_code", "department", "floor", "contact", "description"]
    updates = {f: data[f] for f in fields if f in data}
    if updates:
        set_clause = ", ".join(f"{k}=?" for k in updates)
        db.execute(f"UPDATE offices SET {set_clause} WHERE id=?", (*updates.values(), oid))
        db.commit()
    office = dict(db.execute("SELECT o.*, b.name as building_name FROM offices o JOIN buildings b ON b.id=o.building_id WHERE o.id=?", (oid,)).fetchone())
    db.close()
    return jsonify(office)


@app.route("/api/offices/<int:oid>", methods=["DELETE"])
@admin_required
def api_delete_office(oid):
    db = get_db()
    db.execute("DELETE FROM offices WHERE id=?", (oid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})


# ---------------------------------------------------------------------------
# Spaces — POST / PUT / DELETE
# ---------------------------------------------------------------------------

@app.route("/api/spaces", methods=["POST"])
@admin_required
def api_add_space():
    data = request.get_json()
    if not data.get("building_id") or not data.get("name") or not data.get("space_type"):
        return jsonify({"error": "building_id, name and space_type are required"}), 400
    try:
        db = get_db()
        cur = db.execute(
            "INSERT INTO spaces (building_id,name,short_code,space_type,floor,capacity,description) VALUES (?,?,?,?,?,?,?)",
            (
                int(data["building_id"]),
                data["name"],
                data.get("short_code", ""),
                data["space_type"],
                int(data.get("floor", 0)),
                int(data["capacity"]) if data.get("capacity") else None,
                data.get("description", ""),
            ),
        )
        db.commit()
        space = dict(db.execute("SELECT s.*, b.name as building_name FROM spaces s JOIN buildings b ON b.id=s.building_id WHERE s.id=?", (cur.lastrowid,)).fetchone())
        db.close()
        return jsonify(space), 201
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/spaces/<int:sid>", methods=["PUT"])
@admin_required
def api_update_space(sid):
    data = request.get_json()
    db = get_db()
    existing = db.execute("SELECT * FROM spaces WHERE id=?", (sid,)).fetchone()
    if not existing:
        db.close()
        return jsonify({"error": "Not found"}), 404
    fields  = ["building_id", "name", "short_code", "space_type", "floor", "capacity", "description"]
    updates = {f: data[f] for f in fields if f in data}
    if updates:
        set_clause = ", ".join(f"{k}=?" for k in updates)
        db.execute(f"UPDATE spaces SET {set_clause} WHERE id=?", (*updates.values(), sid))
        db.commit()
    space = dict(db.execute("SELECT s.*, b.name as building_name FROM spaces s JOIN buildings b ON b.id=s.building_id WHERE s.id=?", (sid,)).fetchone())
    db.close()
    return jsonify(space)


@app.route("/api/spaces/<int:sid>", methods=["DELETE"])
@admin_required
def api_delete_space(sid):
    db = get_db()
    db.execute("DELETE FROM spaces WHERE id=?", (sid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})

@app.route("/schedule", methods=["GET"])
def schedule():
    return render_template("schedule.html")

@app.route("/api/booking/auth", methods=["POST"])
def booking_auth():
    data = request.get_json() or {}
    if not check_rate_limit("auth"):
        return jsonify({"success": False, "error": "Too many login attempts. Please try again later."}), 429
    if BOOKING_PASSWORD and secrets.compare_digest(data.get("password", ""), BOOKING_PASSWORD):
        session['booking_authenticated'] = True
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Incorrect password"}), 401

@app.route("/api/booking/status", methods=["GET"])
def booking_status():
    return jsonify({"authenticated": bool(session.get('booking_authenticated'))})

@app.route("/api/bookings", methods=["POST"])
@booking_required
def add_bookings():
    data = request.get_json(silent=True) or {}

    # Core fields that are always required
    required = ["date", "start_time", "end_time", "purpose", "booked_by", "contact"]
    if not all(k in data and str(data[k]).strip() for k in required):
        return jsonify({"error": "Please fill all input spaces"}), 400

    building_id = data.get("building_id") or None
    space_id = data.get("space_id") or None

    # Enforce either/or: exactly one of building_id / space_id
    if bool(building_id) == bool(space_id):
        return jsonify({"error": "Select either a building or a space, not both."}), 400

    date = data.get("date")
    start_time = data.get("start_time")
    end_time = data.get("end_time")

    try:
        booking_date = datetime.strptime(date, "%Y-%m-%d").date()
        start = datetime.strptime(start_time, "%H:%M")
        end = datetime.strptime(end_time, "%H:%M")
        if end <= start:
            return jsonify({"error": "End time must be later than start time."}), 400
        if booking_date < datetime.now().date():
            return jsonify({"error": "Bookings cannot be made for a past date."}), 400
        if len(str(data.get("purpose", ""))) > 200 or len(str(data.get("booked_by", ""))) > 120 or len(str(data.get("contact", ""))) > 80:
            return jsonify({"error": "One or more booking fields are too long."}), 400
        if not re.fullmatch(r"[+0-9 ()-]{7,30}", str(data.get("contact", ""))):
            return jsonify({"error": "Enter a valid contact number."}), 400

        db = get_db()

        if building_id:
            valid_target = db.execute("SELECT 1 FROM buildings WHERE id=?", (building_id,)).fetchone()
        else:
            valid_target = db.execute("SELECT 1 FROM spaces WHERE id=?", (space_id,)).fetchone()
        if not valid_target:
            db.close()
            return jsonify({"error": "The selected building or space does not exist."}), 400

        # ---- Conflict check ----
        # Two bookings overlap if: existing.start < new.end AND existing.end > new.start
        if space_id:
            conflict = db.execute(
                """
                SELECT * FROM bookings
                WHERE space_id = ? AND date = ?
                  AND start_time < ? AND end_time > ?
                """,
                (space_id, date, end_time, start_time),
            ).fetchone()
        else:
            conflict = db.execute(
                """
                SELECT * FROM bookings
                WHERE building_id = ? AND space_id IS NULL AND date = ?
                  AND start_time < ? AND end_time > ?
                """,
                (building_id, date, end_time, start_time),
            ).fetchone()

        if conflict:
            db.close()
            return jsonify({
                "error": "That slot is already booked for the selected date and time. "
                         "Try a different time, date, or space."
            }), 409

        cur = db.execute(
            "INSERT INTO bookings (building_id,space_id,date,start_time,end_time,purpose,booked_by,contact) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (
                building_id,
                space_id,
                date,
                start_time,
                end_time,
                data.get("purpose"),
                data.get("booked_by"),
                data.get("contact"),
            ),
        )
        db.commit()
        new_id = cur.lastrowid
        db.close()
        return jsonify({"success": "Booking added", "id": new_id}), 201
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/bookings", methods=["GET"])
@booking_required
def get_bookings():
    db = get_db()
    today = datetime.now().strftime("%Y-%m-%d")
    bookings = db.execute("""
        SELECT bk.*, b.name as building_name, s.name as space_name
        FROM bookings bk
        LEFT JOIN buildings b ON b.id = bk.building_id
        LEFT JOIN spaces s ON s.id = bk.space_id
        WHERE bk.date = ?
        ORDER BY bk.start_time
    """, (today,)).fetchall()
    db.close()
    return jsonify([dict(b) for b in bookings])


@app.route("/api/bookings/<int:bid>", methods=["DELETE"])
@booking_required
def delete_booking(bid):
    db = get_db()
    db.execute("DELETE FROM bookings WHERE id=?", (bid,))
    db.commit()
    db.close()
    return jsonify({"success": "Booking deleted successfully"})
#--------------------------------------------------------------------------
# Route finder using A* Search
#--------------------------------------------------------------------------

# Get all nodes — used to render them on the admin map
@app.route("/api/path/nodes", methods=["GET"])
def get_path_nodes():
    db = get_db()
    nodes = [dict(n) for n in db.execute("""
        SELECT n.*, b.name as building_name 
        FROM path_nodes n 
        LEFT JOIN buildings b ON b.id = n.building_id
    """).fetchall()]
    db.close()
    return jsonify(nodes)


# Add a new node — called when admin clicks on the map
@app.route("/api/path/nodes", methods=["POST"])
@admin_required
def add_path_node():
    data = request.get_json()
    db = get_db()
    cur = db.execute(
        "INSERT INTO path_nodes (name, latitude, longitude, node_type, building_id) VALUES (?,?,?,?,?)",
        (
            data.get("name", ""),
            float(data["latitude"]),
            float(data["longitude"]),
            data.get("node_type", "junction"),
            data.get("building_id") or None,
        )
    )
    db.commit()
    node = dict(db.execute("SELECT * FROM path_nodes WHERE id=?", (cur.lastrowid,)).fetchone())
    db.close()
    return jsonify(node), 201


# Delete a node — removes the node and all its edges (CASCADE handles edges)
@app.route("/api/path/nodes/<int:nid>", methods=["DELETE"])
@admin_required
def delete_path_node(nid):
    db = get_db()
    db.execute("DELETE FROM path_nodes WHERE id=?", (nid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})


# Get all edges — used to draw connections on the admin map
@app.route("/api/path/edges", methods=["GET"])
@admin_required
def get_path_edges():
    db = get_db()
    edges = [dict(e) for e in db.execute("""
        SELECT e.*, 
               fn.latitude as from_lat, fn.longitude as from_lng,
               tn.latitude as to_lat,   tn.longitude as to_lng
        FROM path_edges e
        JOIN path_nodes fn ON fn.id = e.from_node_id
        JOIN path_nodes tn ON tn.id = e.to_node_id
    """).fetchall()]
    db.close()
    return jsonify(edges)


# Add a new edge — called when admin connects two nodes
@app.route("/api/path/edges", methods=["POST"])
@admin_required
def add_path_edge():
    data = request.get_json()
    from_id = int(data["from_node_id"])
    to_id   = int(data["to_node_id"])

    # Calculate distance automatically using Haversine
    # This becomes the edge weight — the g cost in A*
    db = get_db()
    fn = db.execute("SELECT * FROM path_nodes WHERE id=?", (from_id,)).fetchone()
    tn = db.execute("SELECT * FROM path_nodes WHERE id=?", (to_id,)).fetchone()

    lat1, lon1 = math.radians(fn["latitude"]),  math.radians(fn["longitude"])
    lat2, lon2 = math.radians(tn["latitude"]),  math.radians(tn["longitude"])
    dlat, dlon = lat2-lat1, lon2-lon1
    a = math.sin(dlat/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(dlon/2)**2
    distance = round(6371000 * 2 * math.asin(math.sqrt(a)), 2)

    cur = db.execute(
        "INSERT INTO path_edges (from_node_id, to_node_id, distance_meters) VALUES (?,?,?)",
        (from_id, to_id, distance)
    )
    db.commit()
    edge = dict(db.execute("SELECT * FROM path_edges WHERE id=?", (cur.lastrowid,)).fetchone())
    db.close()
    return jsonify(edge), 201


# Delete an edge
@app.route("/api/path/edges/<int:eid>", methods=["DELETE"])
@admin_required
def delete_path_edge(eid):
    db = get_db()
    db.execute("DELETE FROM path_edges WHERE id=?", (eid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})

# ---------------------------------------------------------------------------
# A* search
#----------------------------------------------------------------------------

def astar(db, from_building_id, to_building_id):
    """
    A* pathfinding between two buildings.
    
    Theory recap:
    - f(n) = g(n) + h(n)
    - g(n) = actual distance from start to node n
    - h(n) = heuristic — straight line distance from n to destination
    - We always expand the node with lowest f first (priority queue)
    """
    import heapq

    # ── Find start and end nodes ──────────────────────────────
    # In graph theory terms, find the source vertex and target vertex
    start = db.execute(
        "SELECT * FROM path_nodes WHERE building_id=? AND node_type='building'",
        (from_building_id,)
    ).fetchone()

    end = db.execute(
        "SELECT * FROM path_nodes WHERE building_id=? AND node_type='building'",
        (to_building_id,)
    ).fetchone()

    if not start or not end:
        return None  # No nodes mapped for these buildings yet

    start_id = start["id"]
    end_id   = end["id"]

    # ── Load the entire graph into memory ─────────────────────
    # adjacency list: graph[node_id] = [(neighbour_id, distance), ...]
    # This is the edge set E represented efficiently for traversal
    all_nodes = {n["id"]: dict(n) for n in db.execute("SELECT * FROM path_nodes").fetchall()}
    all_edges = db.execute("SELECT * FROM path_edges WHERE walkable=1").fetchall()

    graph = {}
    for e in all_edges:
        # Only add edge if both nodes actually exist
        if e["from_node_id"] in all_nodes and e["to_node_id"] in all_nodes:
            graph.setdefault(e["from_node_id"], []).append((e["to_node_id"], e["distance_meters"]))
            graph.setdefault(e["to_node_id"],   []).append((e["from_node_id"], e["distance_meters"]))

    # ── Heuristic function h(n) ───────────────────────────────
    # Straight line distance from node n to the destination
    # This is admissible because you can never walk less than straight line
    def heuristic(node_id):
        if node_id not in all_nodes:
            return float('inf')  # unknown node = infinite cost, A* will avoid it
        
        n    = all_nodes[node_id]
        lat1 = math.radians(n["latitude"])
        lon1 = math.radians(n["longitude"])
        lat2 = math.radians(all_nodes[end_id]["latitude"])
        lon2 = math.radians(all_nodes[end_id]["longitude"])
        dlat, dlon = lat2-lat1, lon2-lon1
        a = math.sin(dlat/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(dlon/2)**2
        return 6371000 * 2 * math.asin(math.sqrt(a))

    # ── A* initialization ─────────────────────────────────────
    # open_set is the priority queue — always gives lowest f node next
    # Each entry: (f_score, g_score, node_id)
    open_set = [(heuristic(start_id), 0, start_id)]

    # g_score[n] = best known actual distance from start to n
    # Starts as infinity for all nodes except the start
    g_score = {start_id: 0}

    # came_from[n] = which node we came from to reach n
    # Used to reconstruct the path at the end
    came_from = {}

    # closed_set = nodes fully evaluated, don't revisit
    closed_set = set()

    # ── Main A* loop ──────────────────────────────────────────
    while open_set:
        # Pop the node with lowest f = g + h
        # This is the key difference from Dijkstra — we're guided toward the goal
        f, g, current = heapq.heappop(open_set)

        # Skip if already evaluated
        if current in closed_set:
            continue
        closed_set.add(current)

        # ── Goal check ────────────────────────────────────────
        # If we reached the destination, reconstruct and return the path
        if current == end_id:
            path = []
            while current in came_from:
                path.append(current)
                current = came_from[current]
            path.append(start_id)
            path.reverse()  # path was built backwards, reverse it

            # Convert node IDs to coordinates for the map
            waypoints = [
                {"lat": all_nodes[n]["latitude"], "lng": all_nodes[n]["longitude"]}
                for n in path
            ]
            total_distance = g_score[end_id]
            return {
                "waypoints": waypoints,
                "distance_meters": round(total_distance),
                "walk_minutes":    round(total_distance / 80)
            }

        # ── Expand neighbours ─────────────────────────────────
        # For each node connected to current by an edge
        for neighbour_id, edge_weight in graph.get(current, []):
            if neighbour_id in closed_set:
                continue

            # Tentative g — what would the distance be if we go through current?
            tentative_g = g + edge_weight

            # Only update if this path to neighbour is better than what we knew
            if tentative_g < g_score.get(neighbour_id, float('inf')):
                came_from[neighbour_id] = current
                g_score[neighbour_id]   = tentative_g

                # f = g + h
                # h pulls us toward the goal — nodes closer to destination get lower f
                f_score = tentative_g + heuristic(neighbour_id)
                heapq.heappush(open_set, (f_score, tentative_g, neighbour_id))

    # No path found — the graph might not be fully connected
    return None

# ---------------------------------------------------------------------------
# Activity feed 
# ---------------------------------------------------------------------------

@app.route("/api/activity", methods=["GET"])
def api_activity():
    db = get_db()
    items = []

    # Last 4 buildings added/updated
    for b in db.execute("SELECT name, created_at FROM buildings ORDER BY created_at DESC LIMIT 4").fetchall():
        items.append({"type": "building", "text": f"{b['name']} added", "time": b["created_at"]})

    # Last 3 offices
    for o in db.execute("SELECT o.name, b.name as bname, o.created_at FROM offices o JOIN buildings b ON b.id=o.building_id ORDER BY o.created_at DESC LIMIT 3").fetchall():
        items.append({"type": "office", "text": f"{o['name']} added to {o['bname']}", "time": o["created_at"]})

    # Last 3 spaces
    for s in db.execute("SELECT s.name, b.name as bname, s.created_at FROM spaces s JOIN buildings b ON b.id=s.building_id ORDER BY s.created_at DESC LIMIT 3").fetchall():
        items.append({"type": "space", "text": f"{s['name']} added to {s['bname']}", "time": s["created_at"]})

    # Sort all by time desc
    items.sort(key=lambda x: x["time"] or "", reverse=True)
    db.close()
    return jsonify(items[:10])

@app.route('/ar')
def ar_view():
    return render_template('ar.html')

if __name__ == "__main__":
    init_db()
    debug_mode = os.getenv("FLASK_DEBUG", "0").lower() in {"1", "true", "yes"}
    app.run(debug=debug_mode, port=int(os.getenv("PORT", "5000")), host=os.getenv("HOST", "127.0.0.1"))