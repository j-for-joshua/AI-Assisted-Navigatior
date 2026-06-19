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
from datetime import datetime
import uuid

ADMIN_PASSWORD="moaum-admin"
app = Flask(__name__)
app.config['DATABASE'] = os.path.join(os.path.dirname(__file__), 'instance', 'campus.db')
app.config['SECRET_KEY'] = 'moaum-smartcampus-2025'
load_dotenv()


# ---------------------------------------------------------------------------
# Generate Session ID for Timetable Management
# ---------------------------------------------------------------------------
def get_session_id():
    """Get or create a browser session ID."""
    session_id = request.cookies.get('session_id')
    if not session_id:
        session_id = str(uuid.uuid4())
    return session_id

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

def resolve_location_to_building(db, loc_type, loc_id):
    """Resolve a building, office, or space id to its parent building record."""
    if loc_type == 'building':
        row = db.execute("SELECT * FROM buildings WHERE id=?", (loc_id,)).fetchone()
        return dict(row) if row else None
    if loc_type == 'office':
        row = db.execute("""
            SELECT b.*, o.name as location_name, o.id as location_id, 'office' as location_type
            FROM offices o JOIN buildings b ON b.id = o.building_id WHERE o.id=?
        """, (loc_id,)).fetchone()
        return dict(row) if row else None
    if loc_type == 'space':
        row = db.execute("""
            SELECT b.*, s.name as location_name, s.id as location_id, 'space' as location_type
            FROM spaces s JOIN buildings b ON b.id = s.building_id WHERE s.id=?
        """, (loc_id,)).fetchone()
        return dict(row) if row else None
    return None

# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------
def get_db():
    conn = sqlite3.connect(app.config['DATABASE'])
    conn.row_factory = sqlite3.Row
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
                course_code TEXT,
                course_name TEXT NOT NULL,
                day_of_week INTEGER NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT NOT NULL,
                venue TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)
        db.commit()

client = genai.Client()

# ---------------------------------------------------------------------------
# AI Chat helpers
# ---------------------------------------------------------------------------
def get_building_from_response(response_text, db):
    """Try to detect which building Gemini mentioned."""
    buildings = db.execute("SELECT * FROM buildings").fetchall()
    response_lower = response_text.lower()
    for b in buildings:
        if b['name'].lower() in response_lower or (b['short_name'] and b['short_name'].lower() in response_lower):
            return dict(b)
    return None

def generate_natural_response(query, building, db):
    """Generate a natural response using Gemini 3.5 about the building."""
    campus_context = get_campus_context(db)
    
    try:
        prompt = f"""You are a helpful campus navigation assistant for MOAUM.

Campus data:
{campus_context}

User asked: "{query}"
They want to know about: {building['name']}

Give a friendly, conversational response (1-2 sentences) about {building['name']}. Include How to get there. Be helpful and natural. 
Do not include building coordinates unless user asks spacifically.
Use weather varible in responses if necessary for example if it's going to rain or it's very hot.
Do not include Building name in the conversation unless user spelt it wrong"""
        
        response = client.models.generate_content(
            model="gemini-3.5-flash",
            contents=prompt
        )
        
        if response and response.text:
            return response.text
        else:
            return f"I found {building['name']} for you. Check the map to explore more details."
    
    except Exception as e:
        print(f"Gemini Error: {str(e)}")
        return f"I found {building['name']} for you. Check the map to explore more details."

# ---------------------------------------------------------------------------
# Timetable Management
# ---------------------------------------------------------------------------
def parse_timetable_from_image(image_bytes, filename):
    """Extract timetable from image using Gemini 3.5."""
    try:
        # Determine MIME type
        mime_type = "image/jpeg"
        if filename.lower().endswith('.png'):
            mime_type = "image/png"
        elif filename.lower().endswith('.webp'):
            mime_type = "image/webp"
        
        prompt = """Extract the timetable/schedule from this image. Return ONLY valid JSON:
{
  "courses": [
    {"course_code": "CMP 411", "course_name": "Data Structures", "day": "Monday", "start_time": "09:00", "end_time": "11:00", "venue": "Engineering Block"}
  ]
}

Days: Monday, Tuesday, Wednesday, Thursday, Friday, Saturday
Times: 24-hour format (HH:MM)
Extract ALL courses visible."""
        
        response = client.models.generate_content(
            model="gemini-3.5-flash",
            contents=[
                prompt,
                genai.types.Part(
                    inline_data=genai.types.Blob(
                        mime_type=mime_type,
                        data=image_bytes
                    )
                )
            ]
        )
        
        if response and response.text:
            text = response.text.strip()
            if text.startswith("```"):
                text = text.split("```")[1].replace("json", "").strip()
            return json.loads(text)
        return None
    
    except Exception as e:
        print(f"Image parsing error: {str(e)}")
        return None


def parse_timetable_from_pdf(pdf_file):
    """Extract text from PDF and parse timetable."""
    try:
        pdf_reader = PyPDF2.PdfReader(pdf_file)
        text = ""
        for page in pdf_reader.pages:
            text += page.extract_text()
        
        prompt = f"""Parse this timetable text and return ONLY valid JSON:
{{
  "courses": [
    {{"course_code": "CMP 411", "course_name": "Course Name", "day": "Monday", "start_time": "09:00", "end_time": "11:00", "venue": "Building Name"}}
  ]
}}

Days: Monday, Tuesday, Wednesday, Thursday, Friday, Saturday
Times: 24-hour format (HH:MM)

Text:
{text}"""
        
        response = client.models.generate_content(
            model="gemini-3.5-flash",
            contents=prompt
        )
        
        if response and response.text:
            text = response.text.strip()
            if text.startswith("```"):
                text = text.split("```")[1].replace("json", "").strip()
            return json.loads(text)
        return None
    
    except Exception as e:
        print(f"PDF parsing error: {str(e)}")
        return None


def parse_timetable_from_text(text_input):
    """Parse timetable from plain text."""
    try:
        prompt = f"""Parse this timetable text and return ONLY valid JSON:
{{
  "courses": [
    {{"course_code": "CMP 411", "course_name": "Data Structures", "day": "Monday", "start_time": "09:00", "end_time": "11:00", "venue": "Engineering"}}
  ]
}}

Days: Monday, Tuesday, Wednesday, Thursday, Friday, Saturday
Times: 24-hour format (HH:MM)

Text:
{text_input}"""
        
        response = client.models.generate_content(
            model="gemini-3.5-flash",
            contents=prompt
        )
        
        if response and response.text:
            text = response.text.strip()
            if text.startswith("```"):
                text = text.split("```")[1].replace("json", "").strip()
            return json.loads(text)
        return None
    
    except Exception as e:
        print(f"Text parsing error: {str(e)}")
        return None


def get_building_id_from_venue(venue_name, db):
    """Find building ID from venue/location name."""
    if not venue_name:
        return None
    
    venue_lower = venue_name.lower()
    buildings = db.execute("SELECT * FROM buildings").fetchall()
    
    for b in buildings:
        if b['name'].lower() in venue_lower or (b['short_name'] and b['short_name'].lower() in venue_lower):
            return b['id']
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
            'from': f"{current['course_name']} ({current['course_code']})",
            'to': f"{next_class['course_name']} ({next_class['course_code']})",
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
    """Handle timetable upload from image, PDF, or text."""
    session_id = get_session_id()
    db = get_db()

    print("request.files keys:", request.files.keys())
    print("request.form keys:", request.form.keys()) 
    
    try:
        schedule = None
        
        # Handle image upload
        if 'image' in request.files:
            image_data = request.files['image']
            if image_data.filename:
                image_bytes = image_data.read()
                schedule = parse_timetable_from_image(image_bytes, image_data.filename)
        
        # Handle PDF upload
        elif 'pdf' in request.files:
            pdf_file = request.files['pdf']
            if pdf_file.filename:
                schedule = parse_timetable_from_pdf(pdf_file)
        
        # Handle text input
        elif 'text' in request.form:
            text_input = request.form.get('text', '').strip()
            if text_input:
                schedule = parse_timetable_from_text(text_input)
        
        if not schedule or 'courses' not in schedule:
            return jsonify({
                "success": False,
                "error": "Could not parse timetable. Try a clearer image or different format."
            }), 400
        
        # Clear old timetables for this session
        db.execute("DELETE FROM timetables WHERE session_id = ?", (session_id,))
        
        # Store in database
        days_map = {'Monday': 0, 'Tuesday': 1, 'Wednesday': 2, 'Thursday': 3, 'Friday': 4, 'Saturday': 5}
        
        for course in schedule['courses']:
            day_num = days_map.get(course.get('day', 'Monday'), 0)
            building_id = get_building_id_from_venue(course.get('venue', ''), db)
            
            db.execute("""
                INSERT INTO timetables 
                (session_id, building_id, course_code, course_name, day_of_week, start_time, end_time, venue)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                session_id,
                building_id,
                course.get('course_code', ''),
                course.get('course_name', ''),
                day_num,
                course.get('start_time', ''),
                course.get('end_time', ''),
                course.get('venue', '')
            ))
        
        db.commit()
        
        # Calculate energy insights
        insights = calculate_energy_between_classes(db, session_id)
        db.close()
        
        return jsonify({
            "success": True,
            "courses_extracted": len(schedule['courses']),
            "courses": schedule['courses'],
            "energy_insights": insights,
            "message": f"Extracted {len(schedule['courses'])} courses from your timetable"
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
    try:
        data = request.get_json()
        if not data:
            return jsonify({"error": "No data received"}), 400
            
        query = (data.get("query") or "").strip()
        history = data.get("history", [])
        weather = data.get("weather", "")
        
        if not query:
            return jsonify({"error": "Empty query"}), 400

        db = get_db()
        try:
            buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
            offices = [dict(o) for o in db.execute(
                "SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id=b.id"
            ).fetchall()]
            spaces = [dict(s) for s in db.execute(
                "SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id"
            ).fetchall()]
            routes = [dict(r) for r in db.execute("""
                SELECT d.*, f.name as from_name, t.name as to_name
                FROM directions d
                JOIN buildings f ON f.id = d.from_building_id
                JOIN buildings t ON t.id = d.to_building_id
            """).fetchall()]
        except Exception as db_err:
            db.close()
            print(f"DB error: {db_err}")
            return jsonify({"error": f"Database error: {str(db_err)}"}), 500
        finally:
            db.close()

        system_prompt = f"""You are the MOAUM Navigator assistant for Moses Orshio Adasu University (MOAUM), Makurdi, Benue State, Nigeria.
You help students, staff and visitors find buildings, offices, spaces and walking routes on campus.

Guidelines:
- Always be specific — give floor numbers, building names, contact info where available
- For directions, use the saved routes data. If no route exists, give general guidance
- If multiple locations match, list them all
- Keep answers concise but complete
- If a question is unrelated to the campus, politely say you only assist with campus navigation

CAMPUS DATA:

BUILDINGS:
{json.dumps(buildings, indent=2)}

OFFICES:
{json.dumps(offices, indent=2)}

SPACES:
{json.dumps(spaces, indent=2)}

ROUTES:
{json.dumps(routes, indent=2)}
"""
        if weather:
            system_prompt += f"\n\nCURRENT WEATHER IN MAKURDI: {weather}"

        contents = []
        for msg in history[-6:]:
            role = "user" if msg.get("role") == "user" else "model"
            contents.append(types.Content(role=role, parts=[types.Part(text=msg.get("text", ""))]))
        contents.append(types.Content(role="user", parts=[types.Part(text=query)]))

        try:
            gemini_client = genai.Client()
            response = gemini_client.models.generate_content(
                model="gemini-2.0-flash",
                config=types.GenerateContentConfig(system_instruction=system_prompt),
                contents=contents,
            )
            response_text = response.text.strip()
        except Exception as gemini_err:
            print(f"Gemini error: {gemini_err}")
            return jsonify({
                "response": "I'm having trouble connecting to the AI right now. Please try again shortly.",
                "building": None,
                "redirect": False,
                "map_url": None,
                "error_detail": str(gemini_err)
            }), 500

        matched_building = None
        for b in buildings:
            if b["name"].lower() in response_text.lower():
                matched_building = b
                break

        return jsonify({
            "response": response_text,
            "building": matched_building,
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
        password = request.form.get("password", "")
        if password == ADMIN_PASSWORD:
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
    to_id = request.args.get("to", type=int)
    if not from_id or not to_id:
        return jsonify({"error": "Provide from and to building IDs"}), 400

    db = get_db()
    # finds direction from A-B and B-A
    stored = db.execute(
        """SELECT * FROM directions 
        WHERE (from_building_id=? AND to_building_id=?)
            OR (from_building_id=? AND to_building_id=?)""",
        (from_id, to_id, to_id, from_id)
    ).fetchone()
    frm = db.execute("SELECT * FROM buildings WHERE id=?", (from_id,)).fetchone()
    to = db.execute("SELECT * FROM buildings WHERE id=?", (to_id,)).fetchone()
    
    if not frm or not to:
        db.close()
        return jsonify({"error": "Building not found"}), 404
    
    if stored:
        waypoints = [dict(w) for w in db.execute("""
            SELECT * FROM route_waypoints 
            WHERE direction_id=? 
            ORDER BY sequence
        """, (stored["id"],)).fetchall()]
        
        # Reverse waypoints if route was found in opposite direction
        is_reversed = (stored["from_building_id"] == to_id)
        if is_reversed:
            waypoints = list(reversed(waypoints))
        
        db.close()
        return jsonify({
            "from": dict(frm),
            "to": dict(to),
            "instruction": stored["instruction"],
            "distance_meters": stored["distance_meters"],
            "walk_minutes": stored["walk_minutes"],
            "landmarks": stored["landmarks"],
            "waypoints": waypoints,
        })

    # Compute straight-line distance
    lat1, lon1 = math.radians(frm["latitude"]), math.radians(frm["longitude"])
    lat2, lon2 = math.radians(to["latitude"]), math.radians(to["longitude"])
    dlat, dlon = lat2 - lat1, lon2 - lon1
    a = math.sin(dlat/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin(dlon/2)**2
    distance_m = round(6371000 * 2 * math.asin(math.sqrt(a)))
    walk_min = round(distance_m / 80)  # avg 80 m/min walking

    instruction = (
        f"From the {frm['name']}, head toward the {to['name']}. "
        f"The straight-line distance is approximately {distance_m} metres, "
        f"which is about a {walk_min}-minute walk across campus."
    )

    db.close()
    return jsonify({
        "from": dict(frm),
        "to": dict(to),
        "instruction": instruction,
        "distance_meters": distance_m,
        "walk_minutes": walk_min,
        "landmarks": None,
    })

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

if __name__ == "__main__":
    init_db()
    app.run(debug=True, port=5000, host="0.0.0.0")