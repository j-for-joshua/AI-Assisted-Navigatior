from flask import Flask, render_template, request, jsonify, redirect, url_for, session
from functools import wraps
from dotenv import load_dotenv
from google import genai
from google.genai import types
from groq import Groq

import concurrent.futures
import sqlite3
import os
import json
import math
import re
import time
import difflib
import heapq
import PyPDF2
from datetime import datetime
import uuid

load_dotenv()

app = Flask(__name__)
app.config['DATABASE'] = os.path.join(os.path.dirname(__file__), 'instance', 'campus.db')
app.config['SECRET_KEY'] = os.getenv("SECRET_KEY")

_gemini_client = genai.Client()

ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD")
BOOKING_PASSWORD = os.getenv("BOOKING_PASSWORD")
GEMINI_MODEL = "gemini-3.5-flash"
GEMINI_TIMEOUT_SECONDS = 7
GROQ_MODEL = "openai/gpt-oss-120b"

# Groq client with a request timeout
_groq_client = (
    Groq(api_key=os.getenv("GROQ_API_KEY"), timeout=10.0)
    if os.getenv("GROQ_API_KEY") else None
)

# Thread pool used to enforce the Gemini request timeout
_llm_pool = concurrent.futures.ThreadPoolExecutor(max_workers=8)

# Average walking speed used to turn distances into minutes
WALK_METERS_PER_MINUTE = 80

# Shared day-name to day-of-week mappings
DAYS_MAP = {'monday': 0, 'tuesday': 1, 'wednesday': 2, 'thursday': 3, 'friday': 4, 'saturday': 5}
DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']


# Generate Session ID for Timetable Management
def get_session_id():
    if 'session_id' not in session:
        session['session_id'] = str(uuid.uuid4())
    return session['session_id']


# Authentication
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


# Rate limiting and lightweight CSRF guard
_rate_limits = {}
_RATE_LIMIT_WINDOW = 60
_RATE_LIMITS = {
    "auth": (5, _RATE_LIMIT_WINDOW),
    "chat": (30, _RATE_LIMIT_WINDOW),
    "upload": (10, _RATE_LIMIT_WINDOW),
}


def check_rate_limit(bucket):
    """Simple per-IP sliding-window limiter. In-memory, so it resets on restart —
    fine for a single-instance deploy, not meant to survive multiple workers."""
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
    """Reject cross-site browser mutations while allowing non-browser API clients
    (e.g. curl, the CLI tool) that send no Origin/Referer header at all."""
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


# Database helpers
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


# Geometry helpers
def haversine_distance(lat1, lon1, lat2, lon2):
    """Great-circle distance in meters between two lat/lng points."""
    lat1, lon1, lat2, lon2 = map(math.radians, [lat1, lon1, lat2, lon2])
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    a = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 6371000 * 2 * math.asin(math.sqrt(a))


def get_compass_direction(lat1, lon1, lat2, lon2):
    """8-point compass direction from point 1 to point 2 (e.g. 'northeast')."""
    dlat = lat2 - lat1
    dlon = (lon2 - lon1) * math.cos(math.radians(lat1))
    angle = math.degrees(math.atan2(dlon, dlat)) % 360
    directions = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest']
    return directions[round(angle / 45) % 8]


# AI context
def get_compressed_context(buildings, offices, spaces):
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

    return "\n".join(lines)


_campus_context_cache = None
_campus_context_dirty = True  # set True whenever buildings change


def get_cached_context():
    global _campus_context_cache, _campus_context_dirty
    if _campus_context_dirty or _campus_context_cache is None:
        db = get_db()
        buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
        offices = [dict(o) for o in db.execute("SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id=b.id").fetchall()]
        spaces = [dict(s) for s in db.execute("SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id").fetchall()]
        db.close()
        _campus_context_cache = get_compressed_context(buildings, offices, spaces)
        _campus_context_dirty = False
    return _campus_context_cache


# Timetable management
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


def _timetable_prompt(text, venue_hints):
    """Prompt shared by the Gemini and Groq timetable parsers."""
    venue_block = (
        "KNOWN CAMPUS VENUES (when a venue clearly matches one of these, return that "
        "venue's full name exactly as listed; otherwise keep the venue as written):\n"
        f"{venue_hints}\n\n" if venue_hints else ""
    )
    return f"""Parse this university timetable and return ONLY valid JSON with no extra text, in this exact shape:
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

{venue_block}TIMETABLE TEXT:
{text[:8000]}
"""


def parse_timetable_with_gemini(text, venue_hints=""):
    """Primary parser. Returns a dict with a "courses" key, or raises on failure."""
    response = _gemini_client.models.generate_content(
        model=GEMINI_MODEL,
        contents=_timetable_prompt(text, venue_hints),
    )
    if not response or not response.text:
        raise ValueError("Gemini returned an empty response")

    raw = response.text.strip()
    if raw.startswith("```"):
        raw = raw.split("```")[1].replace("json", "").strip()
    return json.loads(raw)


def parse_timetable_with_groq(text, venue_hints=""):
    """Second fallback. Returns a dict with a "courses" key, or raises on failure."""
    if _groq_client is None:
        raise RuntimeError("GROQ_API_KEY is not set")

    # Plain-text JSON output with lenient parsing. Reasoning effort is kept low so
    # token budget is spent on the JSON rather than on hidden reasoning.
    resp = _groq_client.chat.completions.create(
        model=GROQ_MODEL,
        messages=[
            {"role": "system", "content": (
                "You extract structured timetable data as JSON. Respond with ONLY the JSON "
                "object described by the user -- no explanation, no preamble, no markdown "
                "code fences, no reasoning shown, nothing before or after the JSON."
            )},
            {"role": "user", "content": _timetable_prompt(text, venue_hints)},
        ],
        temperature=0.2,
        max_tokens=4096,
        extra_body={"reasoning_effort": "low"},
    )
    choice = resp.choices[0]
    raw = (choice.message.content or "").strip()
    if not raw:
        raise ValueError(f"Groq returned an empty response (finish_reason={choice.finish_reason})")

    if raw.startswith("```"):
        raw = raw.split("```")[1].replace("json", "").strip()

    # Extract the JSON object if the model wrapped it in extra text
    if not raw.startswith("{"):
        start, end = raw.find("{"), raw.rfind("}")
        if start != -1 and end != -1 and end > start:
            raw = raw[start:end + 1]

    return json.loads(raw)


def parse_timetable_text(text, venue_hints=""):
    """
    Tries Gemini (with a timeout) -> Groq for timetable parsing, mirroring the same
    fallback pattern used for /api/chat. Returns the parsed dict, or None if
    both providers fail so the caller can show a "please paste as text" error.
    """
    future = _llm_pool.submit(parse_timetable_with_gemini, text, venue_hints)
    try:
        result = future.result(timeout=GEMINI_TIMEOUT_SECONDS)
        if result:
            return result
        print("Gemini timetable parse returned nothing, trying Groq")
    except concurrent.futures.TimeoutError:
        print(f"Gemini timetable parse took longer than {GEMINI_TIMEOUT_SECONDS}s, trying Groq")
    except Exception as e:
        print(f"Gemini timetable parse error: {e}, trying Groq")

    try:
        result = parse_timetable_with_groq(text, venue_hints)
        if result:
            return result
        print("Groq timetable parse returned nothing")
    except Exception as e:
        print(f"Groq timetable parse error: {e}")

    return None


# Inline timetable detection. These regex checks run on every chat message
# before any model call. A course match is a course code followed by a venue,
# e.g. 'CMP 441 - TLT A'.
_COURSE_CODE_PATTERN = re.compile(r'[A-Za-z]{2,6}\s?\d{3}\s*[-\u2013\u2014]\s*\S+')

# "plan my day", "plan my week", "plan today's route", "plan my schedule", etc.
_PLAN_MY_DAY_PATTERN = re.compile(r'\bplan\s+(?:my|the|today\'?s?)\s*(?:day|week|route|schedule)\b', re.IGNORECASE)


def looks_like_inline_timetable(text, min_matches=2):
    """True if `text` contains at least `min_matches` course-code/venue pairs,
    e.g. 'CMP 441 – TLT A'. Two matches is a deliberately conservative bar —
    a single stray course-code-looking mention in an unrelated question
    shouldn't trigger a full timetable parse."""
    if not text:
        return False
    return len(_COURSE_CODE_PATTERN.findall(text)) >= min_matches


def wants_plan_my_day(text):
    """True if the message is asking the assistant to plan the day/week/route."""
    if not text:
        return False
    return bool(_PLAN_MY_DAY_PATTERN.search(text))


def extract_named_day(text):
    """If the message explicitly names a weekday ('plan my day for Wednesday'),
    return its day_of_week index (0=Monday...5=Saturday); otherwise None, so
    the caller knows to default to today instead."""
    if not text:
        return None
    lower = text.lower()
    for name, idx in DAYS_MAP.items():
        if name in lower:
            return idx
    return None


def safe_day_name(day_num):
    """Returns the day name for a day index, or "today" when the index is outside Monday-Saturday."""
    if day_num is not None and 0 <= day_num < len(DAY_NAMES):
        return DAY_NAMES[day_num]
    return "today"


def fill_missing_times(schedule, first_start_minutes=8 * 60, slot_minutes=60):
    """
    Assigns placeholder times to courses listed without any, keeping the order given.
    Returns (schedule, times_assumed). For each day, courses missing both
    start and end time get consecutive one-hour slots starting at 08:00, in
    listed order. A course with only one of the two gets the other side set
    one hour away. `times_assumed` is True if anything was filled in, so the
    caller can tell the person we guessed instead of pretending we knew.
    """
    def to_hhmm(total_minutes):
        # Clamp so a very long list can never produce an invalid time like 25:00
        total_minutes = max(0, min(total_minutes, 23 * 60 + 59))
        return f"{total_minutes // 60:02d}:{total_minutes % 60:02d}"

    def to_minutes(hhmm):
        h, m = hhmm.split(":")
        return int(h) * 60 + int(m)

    times_assumed = False
    next_slot_by_day = {}  # day name -> next free slot start (minutes)

    for course in schedule.get("courses", []):
        start, end = course.get("start_time"), course.get("end_time")
        day_key = (course.get("day") or "").strip().lower()

        try:
            if not start and not end:
                slot = next_slot_by_day.get(day_key, first_start_minutes)
                course["start_time"] = to_hhmm(slot)
                course["end_time"] = to_hhmm(slot + slot_minutes)
                next_slot_by_day[day_key] = slot + slot_minutes
                times_assumed = True
            elif start and not end:
                course["end_time"] = to_hhmm(to_minutes(start) + slot_minutes)
                times_assumed = True
            elif end and not start:
                course["start_time"] = to_hhmm(to_minutes(end) - slot_minutes)
                times_assumed = True
        except (ValueError, AttributeError):
            # Malformed time string: leave the course unchanged; it will be skipped on storage
            continue

    return schedule, times_assumed


def format_day_plan_as_chat_reply(plan, day_name, times_assumed=False):
    """
    Turns the dict returned by build_day_plan() into a short, friendly chat
    reply — matching the same conversational tone as the main system prompt
    (contractions, no raw field names, no bullet-point dumping of JSON).
    """
    if plan.get("message"):
        # No route to build (single class, everything in one building, etc.)
        return f"For {day_name}: {plan['message']}"

    stops = plan.get("stops", [])
    route = plan.get("route") or {}
    total_minutes = route.get("total_walk_minutes", 0)
    total_distance = route.get("total_distance_meters", 0)

    # A "CMP 441 → CMP 411 → CMP 491" style sequence of the day
    sequence = " → ".join(s["course_code"] for s in stops if s.get("course_code"))

    reply = f"Here's your {day_name} plan: {sequence}. "
    reply += f"That's about {total_distance}m of walking between classes, roughly {total_minutes} minutes total. "

    breaks = plan.get("breaks", [])
    if breaks:
        first_break = breaks[0]
        gap = first_break.get("gap_minutes")
        after = first_break.get("after_course")
        nearest = first_break.get("nearest_facility")
        reply += f"You've got a {gap}-minute gap after {after}"
        if nearest:
            reply += f" — {nearest.get('name', 'a nearby spot')} is close by if you want to wait somewhere."
        else:
            reply += "."
    if times_assumed:
        reply = reply.rstrip()  # avoid a double space before the note
        reply += " You didn't give times, so I assumed back-to-back classes in the order you listed them."

    skipped = plan.get("skipped", [])
    if skipped:
        names = sorted({sk["venue"] for sk in skipped if sk.get("venue")})
        listed = f" ({', '.join(names)})" if names else ""
        reply += f" Heads up, I couldn't place {len(skipped)} of your venues on the map{listed} — an admin may need to add them."

    return reply.strip()


def normalize_venue_key(text):
    """Reduces text to lowercase letters and digits so venue codes compare consistently."""
    return re.sub(r'[^a-z0-9]', '', (text or '').lower())

def _venue_candidates(db):
    """Flat list of (normalized_label, building_id) from buildings AND spaces.
    A space resolves to the building it lives in; spaces with no building_id are
    skipped because there's nothing to route to."""
    candidates = []
    for b in db.execute("SELECT id, name, short_name FROM buildings").fetchall():
        for label in (b['name'], b['short_name']):
            key = normalize_venue_key(label)
            if key:
                candidates.append((key, b['id']))
    for sp in db.execute("SELECT building_id, name, short_code FROM spaces").fetchall():
        if sp['building_id'] is None:
            continue
        for label in (sp['name'], sp['short_code']):
            key = normalize_venue_key(label)
            if key:
                candidates.append((key, sp['building_id']))
    return candidates

def get_building_id_from_venue(venue_name, db):
    """
    Resolves a venue string to a building id using progressively looser matching:
    exact, contained label, containing label, then fuzzy. Returns None if nothing matches.
    """
    venue_key = normalize_venue_key(venue_name)
    if not venue_key:
        return None

    candidates = _venue_candidates(db)
    for b in db.execute("SELECT id, name, short_name FROM buildings").fetchall():
        for label in (b['name'], b['short_name']):
            key = normalize_venue_key(label)
            if key:
                candidates.append((key, b['id']))
    for sp in db.execute("SELECT building_id, name, short_code FROM spaces").fetchall():
        if sp['building_id'] is None:
            continue
        for label in (sp['name'], sp['short_code']):
            key = normalize_venue_key(label)
            if key:
                candidates.append((key, sp['building_id']))

    # 1) exact
    for key, building_id in candidates:
        if key == venue_key:
            return building_id

    # 2) a known label sits inside the venue text (min length 3 to avoid
    #    tiny labels matching by accident); prefer the longest label
    inside = [(key, bid) for key, bid in candidates if len(key) >= 3 and key in venue_key]
    if inside:
        return max(inside, key=lambda kb: len(kb[0]))[1]

    # 3) the venue text sits inside a known label; only trust it if every
    #    hit points at the same building, otherwise it's ambiguous
    if len(venue_key) >= 4:
        contains = {bid for key, bid in candidates if venue_key in key}
        if len(contains) == 1:
            return next(iter(contains))

    # 4) fuzzy fallback with a high cutoff so it only forgives typos
    keys = [key for key, _ in candidates]
    close = difflib.get_close_matches(venue_key, keys, n=1, cutoff=0.85)
    if close:
        for key, building_id in candidates:
            if key == close[0]:
                return building_id

    return None

# Places listed in a chat message: "from A to B, C and D" or "going to A, B and C"
_FROM_TO_PATTERN = re.compile(
    r"\bfrom\s+(.+?)\s+to\s+(.+?)(?:\s+(?:today|tomorrow|tonight)\b|[.?!]|$)",
    re.IGNORECASE,
)
_GOING_TO_PATTERN = re.compile(
    r"\b(?:going|heading|walking|go|head)\s+to\s+(.+?)(?:\s+(?:today|tomorrow|tonight)\b|[.?!]|$)",
    re.IGNORECASE,
)


def _split_place_list(text):
    """Splits 'A, B and C' style text on commas, semicolons, '&' and 'then'.
    'and' is handled by the caller, because some building names contain it."""
    pieces = re.split(r",|;|&|\bthen\b", text, flags=re.IGNORECASE)
    return [piece.strip(" .") for piece in pieces if piece.strip(" .")]


def parse_listed_stops(query, db):
    """
    Reads the places named in a message ("from A to B, C and D" or "going to A, B
    and C") and matches each one to a building.

    Returns None when the message names fewer than two places. Otherwise returns
    {"stop_ids": [...], "unmatched": [...]}: the buildings found, in order, and
    the places that could not be matched.
    """
    match = _FROM_TO_PATTERN.search(query)
    if match:
        places = [match.group(1)] + _split_place_list(match.group(2))
    else:
        match = _GOING_TO_PATTERN.search(query)
        if not match:
            return None
        places = _split_place_list(match.group(1))

    known_names = {key for key, _ in _venue_candidates(db)}
    stop_ids, unmatched, mentioned = [], [], 0

    for place in places:
        # "A and B" is two places, unless the whole phrase is itself a known name
        parts = [place]
        if re.search(r"\band\b", place, re.IGNORECASE) and normalize_venue_key(place) not in known_names:
            parts = re.split(r"\band\b", place, flags=re.IGNORECASE)

        for part in parts:
            part = part.strip(" .")
            if not part:
                continue
            mentioned += 1
            building_id = get_building_id_from_venue(part, db)
            if building_id is None:
                unmatched.append(part)
            elif not stop_ids or stop_ids[-1] != building_id:
                stop_ids.append(building_id)

    if mentioned < 2:
        return None
    return {"stop_ids": stop_ids, "unmatched": unmatched}


def build_stops_plan(stop_ids, db):
    """Plan for an explicit list of building ids, in the same shape as build_day_plan()."""
    route = chain_stops(db, stop_ids)

    unique_ids = list(set(stop_ids))
    placeholders = ",".join("?" * len(unique_ids))
    names = {
        row["id"]: row["name"]
        for row in db.execute(f"SELECT id, name FROM buildings WHERE id IN ({placeholders})", unique_ids).fetchall()
    }

    total_steps = round(route["total_distance_meters"] / 0.762)
    return {
        "day": None,
        "stops": [{"building_id": bid, "building_name": names.get(bid, "")} for bid in stop_ids],
        "skipped": [],
        "route": route,
        "nearby_per_stop": [],
        "breaks": [],
        "total_steps": total_steps,
        "total_calories": round(total_steps * 0.04),
        "class_stop_ids": stop_ids,
        "route_stop_ids": stop_ids,
        "rest_points": [],
        "rest_point_ids": [],
    }


def format_stops_plan_as_chat_reply(plan, unmatched=()):
    """Short chat reply for a route built from places listed in a message."""
    route = plan["route"]
    names = [stop["building_name"] for stop in plan["stops"]]

    reply = f"Here's your route: {' → '.join(names)}. "
    reply += f"That's about {route['total_distance_meters']}m of walking, roughly {route['total_walk_minutes']} minutes. "

    estimated = [seg for seg in route["segments"] if seg["method"] == "straight_line"]
    if estimated:
        reply += f"{len(estimated)} leg(s) aren't on a mapped path yet, so those are straight-line estimates. "
    if unmatched:
        reply += f"I couldn't find {', '.join(unmatched)} on the campus map. "

    reply += "Tap Plan My Day to see it on the map."
    return reply

def get_venue_hints(db, max_chars=3500):
    """Builds a compact 'Name (CODE)' list of known venues for the timetable parser."""
    parts = []
    for b in db.execute("SELECT name, short_name FROM buildings").fetchall():
        parts.append(f"{b['name']} ({b['short_name']})" if b['short_name'] else b['name'])
    for sp in db.execute("SELECT name, short_code FROM spaces").fetchall():
        parts.append(f"{sp['name']} ({sp['short_code']})" if sp['short_code'] else sp['name'])
    return "; ".join(parts)[:max_chars]


def store_parsed_schedule(schedule, session_id, db, clear_mode="all"):
    """
    Takes the dict returned by parse_timetable_text() (i.e. {"courses": [...]})
    and writes valid rows into the `timetables` table for this session.

    clear_mode controls what gets wiped before inserting:
      - "all":        delete every existing row for this session first (a fresh
                       upload replaces the whole week).
      - "days_only":  delete only the rows for the specific day(s) present in
                       `schedule`, leaving any other already-stored days alone.
                       Used by the inline chat feature, since someone typing
                       "here's my Monday classes" into chat shouldn't silently
                       wipe a full week they uploaded earlier via a PDF.

    Returns (inserted_count, skipped_courses) so callers can build their own
    success/error messages.
    """
    courses = schedule.get('courses', []) if schedule else []

    if clear_mode == "all":
        db.execute("DELETE FROM timetables WHERE session_id = ?", (session_id,))
    elif clear_mode == "days_only":
        # Clear only the days present in this batch
        days_present = set()
        for course in courses:
            day_raw = (course.get('day') or '').strip().lower()
            if day_raw in DAYS_MAP:
                days_present.add(DAYS_MAP[day_raw])
        for day_num in days_present:
            db.execute(
                "DELETE FROM timetables WHERE session_id = ? AND day_of_week = ?",
                (session_id, day_num)
            )
    # Any other mode appends without clearing

    skipped_courses = []
    inserted_count = 0

    for course in courses:
        course_code = course.get('course_code') or ''
        start_time = course.get('start_time') or ''
        end_time = course.get('end_time') or ''
        day_raw = (course.get('day') or '').strip().lower()

        if not course_code or not start_time or not end_time or day_raw not in DAYS_MAP:
            skipped_courses.append(course)
            continue

        day_num = DAYS_MAP[day_raw]
        building_id = get_building_id_from_venue(course.get('venue', ''), db)

        db.execute("""
            INSERT INTO timetables
            (session_id, building_id, course_code, day_of_week, start_time, end_time, venue)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, (
            session_id, building_id, course_code, day_num, start_time, end_time,
            course.get('venue') or ''
        ))
        inserted_count += 1

    db.commit()
    return inserted_count, skipped_courses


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

        # Only compare classes on the same day
        if current['day_of_week'] != next_class['day_of_week']:
            continue

        curr_end = datetime.strptime(current['end_time'], '%H:%M')
        next_start = datetime.strptime(next_class['start_time'], '%H:%M')
        time_gap = (next_start - curr_end).total_seconds() / 60  # minutes

        curr_building = db.execute("SELECT latitude, longitude FROM buildings WHERE id = ?", (current['building_id'],)).fetchone() if current['building_id'] else None
        next_building = db.execute("SELECT latitude, longitude FROM buildings WHERE id = ?", (next_class['building_id'],)).fetchone() if next_class['building_id'] else None

        distance_km = 0
        if curr_building and next_building:
            distance_km = haversine_distance(
                curr_building['latitude'], curr_building['longitude'],
                next_building['latitude'], next_building['longitude']
            ) / 1000

        steps = int(distance_km * 1312)  # 1 km ≈ 1312 steps
        calories = steps * 0.04  # rough estimate

        insights.append({
            'from': current['course_code'],
            'to': next_class['course_code'],
            'time_gap_minutes': int(time_gap),
            'distance_meters': int(distance_km * 1000),
            'estimated_steps': steps,
            'estimated_calories': round(calories, 1),
            'tight': time_gap < 15,  # Flag if less than 15 minutes
            'day': DAY_NAMES[current['day_of_week']]
        })

    return insights


def build_timetable_reply(message, courses, skipped_count, history):
    """Returns a natural-language reply to a message sent with a timetable,
    or None if no model responds."""
    ordered = sorted(
        courses,
        key=lambda c: (DAYS_MAP.get((c.get("day") or "").strip().lower(), 99), c.get("start_time") or "")
    )
    course_lines = "\n".join(
        f"{c.get('day') or 'day not given'} | {c.get('course_code') or 'code not given'} | "
        f"{c.get('start_time') or '?'}-{c.get('end_time') or '?'} | {c.get('venue') or 'venue not given'}"
        for c in ordered
    )
    skipped_note = (
        f"- {skipped_count} course(s) could not be read fully and were left out; mention this briefly.\n"
        if skipped_count else ""
    )
    system_prompt = f"""You are the MOAUM Navigator assistant for Moses Orshio Adasu University (MOAUM), Makurdi, Benue State, Nigeria.
A student has just uploaded their timetable together with a message. The timetable was parsed into these courses (day | course code | time | venue):
{course_lines}

Rules:
- Answer the student's message naturally, like a helpful student, using contractions.
- Include the parsed courses in your reply, grouped by day with one line per day, and do not leave any out.
{skipped_note}- Tell them they can tap the Plan My Day button below your reply to get their walking route.
- Plain text only: no bullet points, headers or tables.
- Keep it under 150 words unless the message needs more.
{get_cached_context()}
"""
    text, _ = get_ai_response(system_prompt, history, message)
    return text


@app.route("/api/timetable/upload", methods=["POST"])
def upload_timetable():
    session_id = get_session_id()
    db = get_db()

    try:
        text = None
        message = (request.form.get('message') or '').strip()
        try:
            history = json.loads(request.form.get('history') or '[]')
        except json.JSONDecodeError:
            history = []
        history = [m for m in history if isinstance(m, dict)] if isinstance(history, list) else []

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

        schedule = parse_timetable_text(text, get_venue_hints(db))

        if not schedule or 'courses' not in schedule:
            return jsonify({
                "success": False,
                "error": "Could not parse timetable. Try pasting it as plain text instead."
            }), 400

        # Store the parsed courses for this session
        inserted_count, skipped_courses = store_parsed_schedule(
            schedule, session_id, db, clear_mode="all"
        )

        insights = calculate_energy_between_classes(db, session_id)

        reply = None
        if message:
            reply = build_timetable_reply(message, schedule['courses'], len(skipped_courses), history)

        return jsonify({
            "success": True,
            "courses_extracted": inserted_count,
            "courses_skipped": len(skipped_courses),
            "skipped_courses": skipped_courses,
            "courses": schedule['courses'],
            "energy_insights": insights,
            "reply": reply,
            "message": (
                f"Extracted {inserted_count} courses"
                + (f" ({len(skipped_courses)} couldn't be parsed)" if skipped_courses else "")
            )
        })

    except Exception as e:
        print(f"Upload error: {str(e)}")
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500

    finally:
        db.close()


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
            return jsonify({"courses": [], "insights": []})

        return jsonify({
            "courses": [dict(t) for t in timetables],
            "insights": calculate_energy_between_classes(db, session_id)
        })

    except Exception as e:
        print(f"Get timetable error: {str(e)}")
        return jsonify({"error": str(e)}), 500

    finally:
        db.close()


# Space availability and nearby search (used by the AI tools)
TIME_PATTERN = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def _validate_slot(date, start_time, end_time):
    try:
        datetime.strptime(date, "%Y-%m-%d")
    except (TypeError, ValueError):
        return "date must be in YYYY-MM-DD format"
    if not (TIME_PATTERN.match(start_time or "") and TIME_PATTERN.match(end_time or "")):
        return "start_time and end_time must be in 24-hour HH:MM format"
    if end_time <= start_time:
        return "end_time must be later than start_time"
    return None


def _find_spaces(db, name):
    term = f"%{(name or '').strip().lower()}%"
    rows = db.execute("""
        SELECT s.id, s.name, s.short_code, s.space_type, s.capacity, s.floor, b.name AS building_name
        FROM spaces s JOIN buildings b ON b.id = s.building_id
        WHERE LOWER(s.name) LIKE ? OR LOWER(COALESCE(s.short_code, '')) LIKE ?
        ORDER BY s.name
        LIMIT 5
    """, (term, term)).fetchall()
    return [dict(r) for r in rows]


def check_space_availability(db, space_name, date, start_time, end_time):
    """Checks one named space for a date and time window using the same overlap rule as the booking form."""
    error = _validate_slot(date, start_time, end_time)
    if error:
        return {"error": error}

    matches = _find_spaces(db, space_name)
    if not matches:
        return {"found": False, "message": f"No space matching '{space_name}' was found."}
    if len(matches) > 1:
        return {"found": False, "ambiguous": True, "matches": [m["name"] for m in matches]}

    space = matches[0]
    conflicts = db.execute("""
        SELECT start_time, end_time, purpose FROM bookings
        WHERE space_id = ? AND date = ? AND start_time < ? AND end_time > ?
        ORDER BY start_time
    """, (space["id"], date, end_time, start_time)).fetchall()
    day_bookings = db.execute("""
        SELECT start_time, end_time FROM bookings
        WHERE space_id = ? AND date = ?
        ORDER BY start_time
    """, (space["id"], date)).fetchall()

    return {
        "found": True,
        "space": space["name"],
        "building": space["building_name"],
        "capacity": space["capacity"],
        "date": date,
        "requested": f"{start_time}-{end_time}",
        "available": not conflicts,
        "conflicts": [dict(c) for c in conflicts],
        "booked_that_day": [f"{b['start_time']}-{b['end_time']}" for b in day_bookings],
    }


def find_available_spaces(db, date, start_time, end_time, space_type="", min_capacity=0):
    """Lists spaces that are free for the whole requested window."""
    error = _validate_slot(date, start_time, end_time)
    if error:
        return {"error": error}

    rows = db.execute("""
        SELECT s.name, s.short_code, s.space_type, s.capacity, s.floor, b.name AS building_name
        FROM spaces s JOIN buildings b ON b.id = s.building_id
        WHERE (? = '' OR s.space_type = ?)
          AND COALESCE(s.capacity, 0) >= ?
          AND NOT EXISTS (
              SELECT 1 FROM bookings bk
              WHERE bk.space_id = s.id AND bk.date = ?
                AND bk.start_time < ? AND bk.end_time > ?
          )
        ORDER BY s.capacity DESC
        LIMIT 8
    """, (space_type or "", space_type or "", min_capacity or 0, date, end_time, start_time)).fetchall()
    return {"date": date, "requested": f"{start_time}-{end_time}", "available_spaces": [dict(r) for r in rows]}


def find_nearby_spaces(db, lat, lng, radius=300, type_filter=""):
    """Spaces within `radius` meters of a point, nearest first."""
    query = """
        SELECT s.*, b.name as building_name, b.latitude, b.longitude
        FROM spaces s JOIN buildings b ON b.id = s.building_id
    """
    if type_filter:
        spaces = [dict(s) for s in db.execute(query + " WHERE s.space_type=?", (type_filter,)).fetchall()]
    else:
        spaces = [dict(s) for s in db.execute(query).fetchall()]

    for s in spaces:
        s["distance_meters"] = round(haversine_distance(lat, lng, s["latitude"], s["longitude"]))

    nearby = [s for s in spaces if s["distance_meters"] <= radius]
    nearby.sort(key=lambda x: x["distance_meters"])
    return nearby


# AI tools (function calling)
# One definition per tool; the Gemini and Groq formats are both generated from it.
TOOL_SPECS = [
    {
        "name": "find_nearby_spaces",
        "description": "Find campus buildings or spaces near a given location, within a radius",
        "parameters": {
            "type": "object",
            "properties": {
                "lat": {"type": "number", "description": "User latitude"},
                "lng": {"type": "number", "description": "User longitude"},
                "radius": {"type": "number", "description": "Search radius in meters, default 300"},
            },
            "required": ["lat", "lng"],
        },
    },
    {
        "name": "check_space_availability",
        "description": (
            "Check whether one named lecture hall, theatre, lab or other space is free "
            "for a date and time window. Use this whenever the user asks if a specific hall is free or booked."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "space_name": {"type": "string", "description": "Name or short code of the space, e.g. 'TLT A'"},
                "date": {"type": "string", "description": "Date as YYYY-MM-DD"},
                "start_time": {"type": "string", "description": "Start time, 24-hour HH:MM"},
                "end_time": {"type": "string", "description": "End time, 24-hour HH:MM"},
            },
            "required": ["space_name", "date", "start_time", "end_time"],
        },
    },
    {
        "name": "find_available_spaces",
        "description": (
            "List spaces that are free for a date and time window. Use this when the user asks "
            "which halls are free, or needs a space for a given time."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "date": {"type": "string", "description": "Date as YYYY-MM-DD"},
                "start_time": {"type": "string", "description": "Start time, 24-hour HH:MM"},
                "end_time": {"type": "string", "description": "End time, 24-hour HH:MM"},
                "space_type": {
                    "type": "string",
                    "description": "Optional filter",
                    "enum": ["lecture_hall", "theatre", "lab", "library"],
                },
                "min_capacity": {"type": "number", "description": "Optional minimum seats needed"},
            },
            "required": ["date", "start_time", "end_time"],
        },
    },
]


def _to_gemini_schema(spec):
    return types.Schema(
        type=spec["type"].upper(),
        description=spec.get("description"),
        properties={k: _to_gemini_schema(v) for k, v in spec["properties"].items()} if "properties" in spec else None,
        required=spec.get("required"),
        enum=spec.get("enum"),
    )


GEMINI_TOOLS = types.Tool(function_declarations=[
    types.FunctionDeclaration(
        name=spec["name"],
        description=spec["description"],
        parameters=_to_gemini_schema(spec["parameters"]),
    )
    for spec in TOOL_SPECS
])

GROQ_TOOLS = [{"type": "function", "function": spec} for spec in TOOL_SPECS]


TOOL_HANDLERS = {
    "find_nearby_spaces": lambda db, a: (
        find_nearby_spaces(db, **{k: a[k] for k in ("lat", "lng", "radius") if a.get(k) is not None})
        if a.get("lat") is not None and a.get("lng") is not None else []
    ),
    "check_space_availability": lambda db, a: check_space_availability(
        db, a.get("space_name", ""), a.get("date", ""), a.get("start_time", ""), a.get("end_time", "")
    ),
    "find_available_spaces": lambda db, a: find_available_spaces(
        db, a.get("date", ""), a.get("start_time", ""), a.get("end_time", ""),
        a.get("space_type", ""), a.get("min_capacity", 0)
    ),
}


def run_tool(name, args):
    """Runs one tool with its own DB connection (safe inside worker threads)."""
    handler = TOOL_HANDLERS.get(name)
    if handler is None:
        return {"error": f"Unknown tool: {name}"}
    db = get_db()
    try:
        return handler(db, args)
    except Exception as e:
        return {"error": str(e)}
    finally:
        db.close()


# AI model calls: Gemini -> Groq
def ask_gemini(system_prompt, history, query):
    """Primary model. Returns reply text; raises on any failure."""
    contents = []
    for msg in history[-6:]:
        role = "user" if msg.get("role") == "user" else "model"
        contents.append(types.Content(role=role, parts=[types.Part(text=msg.get("text", ""))]))
    contents.append(types.Content(role="user", parts=[types.Part(text=query)]))

    config = types.GenerateContentConfig(
        system_instruction=system_prompt,
        tools=[GEMINI_TOOLS],
        thinking_config=types.ThinkingConfig(thinking_level="low"),
    )

    response = _gemini_client.models.generate_content(
        model=GEMINI_MODEL, config=config, contents=contents
    )

    parts = response.candidates[0].content.parts
    calls = [p.function_call for p in parts if p.function_call]
    if calls:
        contents.append(response.candidates[0].content)
        contents.append(types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name=call.name,
                    response={"result": run_tool(call.name, dict(call.args))}
                )
                for call in calls
            ],
        ))
        response = _gemini_client.models.generate_content(
            model=GEMINI_MODEL, config=config, contents=contents
        )

    return (response.text or "").strip()


def ask_groq(system_prompt, history, query):
    """Second fallback. Returns reply text; raises on any failure."""
    if _groq_client is None:
        raise RuntimeError("GROQ_API_KEY is not set")

    messages = [{"role": "system", "content": system_prompt}]
    for msg in history[-6:]:
        role = "user" if msg.get("role") == "user" else "assistant"
        messages.append({"role": role, "content": msg.get("text", "")})
    messages.append({"role": "user", "content": query})

    resp = _groq_client.chat.completions.create(
        model=GROQ_MODEL,
        messages=messages,
        tools=GROQ_TOOLS,
        tool_choice="auto",
        temperature=0.6,
        max_tokens=1024,
        extra_body={"reasoning_effort": "low"},
    )
    msg = resp.choices[0].message

    if msg.tool_calls:
        messages.append({
            "role": "assistant",
            "content": msg.content or "",
            "tool_calls": [{
                "id": tc.id,
                "type": "function",
                "function": {"name": tc.function.name, "arguments": tc.function.arguments},
            } for tc in msg.tool_calls],
        })
        for tc in msg.tool_calls:
            try:
                args = json.loads(tc.function.arguments or "{}")
            except json.JSONDecodeError:
                args = {}
            result = run_tool(tc.function.name, args)
            messages.append({
                "role": "tool",
                "tool_call_id": tc.id,
                "content": json.dumps(result),
            })

        resp = _groq_client.chat.completions.create(
            model=GROQ_MODEL,
            messages=messages,
            temperature=0.6,
            max_tokens=1024,
            extra_body={"reasoning_effort": "low"},
        )
        msg = resp.choices[0].message

    return (msg.content or "").strip()


def get_ai_response(system_prompt, history, query):
    """
    Tries Gemini (with a timeout) -> Groq. Returns (text, provider),
    or (None, None) if both fail so the caller can use offline mode.
    """
    # 1) Gemini, with a request timeout
    future = _llm_pool.submit(ask_gemini, system_prompt, history, query)
    try:
        text = future.result(timeout=GEMINI_TIMEOUT_SECONDS)
        if text:
            return text, "gemini"
        print("Gemini returned an empty response, trying Groq")
    except concurrent.futures.TimeoutError:
        print(f"Gemini took longer than {GEMINI_TIMEOUT_SECONDS}s, trying Groq")
    except Exception as e:
        print(f"Gemini error: {e}, trying Groq")

    # 2) Groq
    try:
        text = ask_groq(system_prompt, history, query)
        if text:
            return text, "groq"
        print("Groq returned an empty response, going offline")
    except Exception as e:
        print(f"Groq error: {e}, going offline")

    # 3) Caller falls back to keyword-based offline mode
    return None, None


# Chat routes
@app.route("/api/chat", methods=["POST"])
def chat():
    if not check_rate_limit("chat"):
        return jsonify({"error": "Too many requests. Please try again later."}), 429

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
            payload = process_chat_request(query, history=history, lat=lat, lng=lng, weather=weather, db=db)
        finally:
            db.close()

        return jsonify(payload)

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


@app.route("/api/chat/feedback", methods=["POST"])
def submit_feedback():
    """Stores a person's thumbs up/down rating of a chat reply."""
    data = request.get_json(silent=True) or {}
    db = get_db()
    try:
        db.execute(
            "INSERT INTO query_feedback (query, response, user_rating, was_helpful) VALUES (?, ?, ?, ?)",
            (data.get("query"), data.get("response"), data.get("rating"), data.get("was_helpful")),
        )
        db.commit()
        return jsonify({"feedback_recorded": True})
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    finally:
        db.close()


# Chat pipeline helpers
def get_nearby_buildings(building, db, max_distance=150, limit=2):
    """Buildings within max_distance meters of `building`, closest first."""
    rows = db.execute("SELECT * FROM buildings WHERE id != ?", (building['id'],)).fetchall()
    nearby = []
    for row in rows:
        b = dict(row)
        dist = haversine_distance(building['latitude'], building['longitude'], b['latitude'], b['longitude'])
        if dist <= max_distance:
            b['distance_meters'] = round(dist)
            b['direction'] = get_compass_direction(building['latitude'], building['longitude'], b['latitude'], b['longitude'])
            nearby.append(b)
    nearby.sort(key=lambda x: x['distance_meters'])
    return nearby[:limit]


def get_building_offices(building_id, db):
    """Offices with a usable phone/contact in this building."""
    return [dict(o) for o in db.execute(
        "SELECT * FROM offices WHERE building_id=? AND contact IS NOT NULL AND TRIM(contact) != ''",
        (building_id,)
    ).fetchall()]


def find_building_for_response(response_text, query, db):
    """Best-effort lookup of which building a generated response/query is about (for the map buttons)."""
    query_lower = query.lower()
    response_lower = response_text.lower()

    buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
    for b in buildings:
        if b["name"].lower() in response_lower:
            return b

    space = db.execute(
        "SELECT building_id FROM spaces WHERE LOWER(name) LIKE ? OR LOWER(short_code) LIKE ? LIMIT 1",
        (f"%{query_lower}%", f"%{query_lower}%")
    ).fetchone()
    if space and space['building_id']:
        b = db.execute("SELECT * FROM buildings WHERE id=?", (space['building_id'],)).fetchone()
        if b:
            return dict(b)

    office = db.execute(
        "SELECT building_id FROM offices WHERE LOWER(name) LIKE ? LIMIT 1",
        (f"%{query_lower}%",)
    ).fetchone()
    if office and office['building_id']:
        b = db.execute("SELECT * FROM buildings WHERE id=?", (office['building_id'],)).fetchone()
        if b:
            return dict(b)

    return None


def enrich_with_dynamic_info(response_text, matched_building, user_lat, user_lng, weather_str):
    """
    Appends request-specific info (the asker's live distance and the current
    weather already fetched client-side) to a database-built response.
    """
    if not matched_building:
        return response_text

    extra = []

    if user_lat is not None and user_lng is not None:
        try:
            dist_m = haversine_distance(float(user_lat), float(user_lng),
                                        matched_building['latitude'], matched_building['longitude'])
            if dist_m < 25:
                extra.append("You're right there.")
            else:
                walk_min = max(1, round(dist_m / WALK_METERS_PER_MINUTE))
                extra.append(f"You're about {round(dist_m)}m away — roughly a {walk_min}-minute walk.")
        except (TypeError, ValueError):
            pass

    if weather_str:
        extra.append(f"It's currently {weather_str} out there.")

    if extra:
        return response_text.rstrip() + " " + " ".join(extra)
    return response_text


# Rule-based chatbot — answers common intents straight from the live DB,
# with zero LLM cost or latency.
class RuleBasedChatbot:
    """Rule-based chatbot that generates responses from the database
    without calling Gemini or Groq at all."""

    def __init__(self):
        self.patterns = {
            'where_is': [r'where\s+(?:is|are)\s+(?:the\s+)?(.+?)(?:\?|$)', r'find\s+(?:the\s+)?(.+?)(?:\?|$)'],
            'how_to_get': [r'how\s+(?:do\s+)?(?:i\s+)?get\s+to\s+(?:the\s+)?(.+?)(?:\?|$)', r'directions?\s+to\s+(?:the\s+)?(.+?)(?:\?|$)'],
            'what_is': [r'what\s+(?:is|are)\s+(?:in|at)\s+(?:the\s+)?(.+?)(?:\?|$)', r'what\'?s\s+(?:in|at)\s+(?:the\s+)?(.+?)(?:\?|$)'],
            'when': [r'when\s+(?:is|are)\s+(?:my\s+)?(.+?)(?:\?|$)'],
            'contact': [r'(?:contact|phone|call)\s+(?:for\s+)?(.+?)(?:\?|$)'],
        }

    def classify_intent(self, query):
        q = re.sub(r'[?!.,;]', '', query).lower().strip()
        for intent, patterns in self.patterns.items():
            for pattern in patterns:
                match = re.search(pattern, q, re.IGNORECASE)
                if match:
                    return intent, match.group(1).strip()
        return None, None

    def find_entity(self, entity_name, buildings, offices, spaces):
        entity_lower = entity_name.lower()

        for b in buildings:
            if b['name'].lower() == entity_lower or (b.get('short_name') and b['short_name'].lower() == entity_lower):
                return 'building', b

        for s in spaces:
            if s['name'].lower() == entity_lower or (s.get('short_code') and s['short_code'].lower() == entity_lower):
                return 'space', s

        for o in offices:
            if o['name'].lower() == entity_lower:
                return 'office', o

        return None, None

    def generate_response_where_is(self, entity, entity_type, db):
        if entity_type == 'building':
            b = entity
            parts = []

            if b.get('description'):
                desc = b['description'].strip().rstrip('.')
                first = desc[0].lower() if desc[0].isupper() and not desc.split(' ')[0].isupper() else desc[0]
                parts.append(f"{b['name']} is {first}{desc[1:]}")
            else:
                category_labels = {
                    'academic': 'academic building', 'faculty': 'faculty building',
                    'administrative': 'administrative building', 'department': 'department building',
                    'facility': 'campus facility', 'building': 'building',
                }
                category_label = category_labels.get((b.get('category') or 'building').lower(), 'building')
                article = 'an' if category_label[:1] in 'aeiou' else 'a'
                parts.append(f"{b['name']} is {article} {category_label} on campus")

            nearby = get_nearby_buildings(b, db, max_distance=150, limit=2)
            if nearby:
                bits = [f"{n['direction']} of {n['name']}" for n in nearby]
                parts.append(f"right {' and '.join(bits)}")

            resp = ". ".join(parts) + "."

            offices = get_building_offices(b['id'], db)
            if offices:
                contact_bits = [f"{o['name']} ({o['contact']})" for o in offices[:2]]
                resp += f" You can reach {', '.join(contact_bits)} here."

            resp += " Tap Get Directions and I'll guide you there."
            return resp, b

        elif entity_type == 'space':
            s = entity
            resp = f"{s['name']} is a {s.get('space_type', 'space').replace('_', ' ')} in "
            resp += s.get('building_name', 'campus') or 'campus'
            if s.get('floor') is not None and s.get('floor') != 0:
                resp += f", floor {s['floor']}"
            resp += "."

            if s.get('capacity'):
                resp += f" It seats about {s['capacity']} people."

            if s.get('building_id'):
                offices = get_building_offices(s['building_id'], db)
                if offices:
                    resp += f" For access, you can contact {offices[0]['name']} ({offices[0]['contact']})."

            resp += " Tap Get Directions and I'll guide you there."
            return resp, entity

        elif entity_type == 'office':
            o = entity
            resp = f"{o['name']} is in {o.get('building_name', 'campus')}"
            if o.get('floor') is not None and o.get('floor') != 0:
                resp += f" on floor {o['floor']}"
            resp += "."
            if o.get('department'):
                resp += f" It's part of the {o['department']} department."
            if o.get('contact'):
                resp += f" You can reach them at {o['contact']}."
            resp += " Tap Get Directions and I'll guide you there."
            return resp, entity

    def generate_response_how_to_get(self, entity, entity_type, db):
        if entity_type == 'building':
            b = entity
            resp = f"To get to {b['name']}, use the map's directions feature. "
            if b.get('description'):
                resp += f"It's {b['description'].lower()}. "
            resp += "The map will show you the quickest walking route from your current location."
            return resp, b
        elif entity_type in ['space', 'office']:
            resp = f"Use the map directions feature to navigate to {entity['name']}. "
            resp += "It will show you the best route based on your current location."
            return resp, entity

    def generate_response_what_is(self, entity, entity_type, db):
        if entity_type == 'building':
            b = entity
            resp = f"{b['name']} contains "

            spaces = db.execute("SELECT name, space_type FROM spaces WHERE building_id=? LIMIT 3", (b['id'],)).fetchall()
            offices = db.execute("SELECT name, department FROM offices WHERE building_id=? LIMIT 2", (b['id'],)).fetchall()

            if spaces or offices:
                items = [f"{s['name']} ({s['space_type']})" for s in spaces]
                items += [f"{o['name']} ({o['department']})" for o in offices]
                resp += ", ".join(items[:5])
                if len(spaces) + len(offices) > 5:
                    resp += ", and more."
            else:
                resp += "various facilities and spaces."

            return resp, b
        else:
            return f"I can provide more information about {entity['name']} if you'd like.", entity

    def answer(self, query, db):
        """Returns (response, matched_building, needs_llm_fallback)."""
        intent, entity_name = self.classify_intent(query)
        if not intent or not entity_name:
            return None, None, True

        buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
        offices = [dict(o) for o in db.execute(
            "SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id=b.id"
        ).fetchall()]
        spaces = [dict(s) for s in db.execute(
            "SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id"
        ).fetchall()]

        entity_type, entity = self.find_entity(entity_name, buildings, offices, spaces)
        if not entity:
            return None, None, True

        response = None
        if intent == 'where_is':
            response, entity = self.generate_response_where_is(entity, entity_type, db)
        elif intent == 'how_to_get':
            response, entity = self.generate_response_how_to_get(entity, entity_type, db)
        elif intent == 'what_is':
            response, entity = self.generate_response_what_is(entity, entity_type, db)
        elif intent == 'when':
            return None, None, True  # timetable query — needs the LLM tier
        elif intent == 'contact':
            if entity_type == 'office' and entity.get('contact'):
                response = f"You can reach {entity['name']} at {entity['contact']}."
            else:
                return None, None, True

        if response and not response.endswith(('?', '.')):
            response += '.'

        if entity_type == 'building':
            resolved_building = entity
        elif entity and entity.get('building_id'):
            row = db.execute("SELECT * FROM buildings WHERE id=?", (entity['building_id'],)).fetchone()
            resolved_building = dict(row) if row else None
        else:
            resolved_building = None

        return response, resolved_building, False


# Deterministic request router — handles simple navigation/location intents
# with plain regex and database lookups, before ever reaching for an LLM.
class RequestRouter:
    def classify(self, query):
        q = (query or "").strip()
        if not q:
            return {"intent": "general", "confidence": 0.0}

        lower = q.lower()
        if re.search(r"\b(from|between|to|get to|directions?)\b", lower) and re.search(r"\b(building|library|faculty|office|lab|hall|hostel)\b", lower):
            origin = self._extract_origin(q)
            destination = self._extract_destination(q)
            if origin or destination:
                return {"intent": "navigation", "origin": origin or "current location", "destination": destination or "destination", "confidence": 0.9}

        if re.search(r"\b(where\s+(is|are)|find\s+(the\s+)?(location|building|office|lab|library|hall))\b", lower):
            location = self._extract_location(q)
            return {"intent": "location_lookup", "place": location or q, "confidence": 0.8}

        if re.search(r"\b(what\s+(is|are)|who\s+is|when\s+(is|are)|contact|phone|call|schedule)\b", lower):
            return {"intent": "faq", "query": q, "confidence": 0.7}

        return {"intent": "general", "query": q, "confidence": 0.5}

    def _extract_origin(self, query):
        match = re.search(r"from\s+(?:the\s+)?(.+?)(?:\s+to\s+|\?|$)", query, re.IGNORECASE)
        return match.group(1).strip() if match else None

    def _extract_destination(self, query):
        match = re.search(r"to\s+(?:the\s+)?(.+?)(?:\?|$)", query, re.IGNORECASE)
        if match:
            return match.group(1).strip()
        match = re.search(r"get\s+(?:to|there)\s+(?:the\s+)?(.+?)(?:\?|$)", query, re.IGNORECASE)
        return match.group(1).strip() if match else None

    def _extract_location(self, query):
        match = re.search(r"(?:where\s+(?:is|are)|find\s+(?:the\s+)?)((?:.+?))(?:\?|$)", query, re.IGNORECASE)
        return match.group(1).strip() if match else query.strip()


def get_location_lookup(db, place):
    place_clean = (place or "").strip()
    if not place_clean:
        return None
    place_lower = place_clean.lower()
    building = db.execute("SELECT * FROM buildings WHERE LOWER(name)=? OR LOWER(short_name)=? LIMIT 1", (place_lower, place_lower)).fetchone()
    if building:
        return {"kind": "building", "entity": dict(building)}
    space = db.execute("SELECT s.*, b.name as building_name FROM spaces s JOIN buildings b ON b.id=s.building_id WHERE LOWER(s.name)=? OR LOWER(s.short_code)=? LIMIT 1", (place_lower, place_lower)).fetchone()
    if space:
        return {"kind": "space", "entity": dict(space)}
    office = db.execute("SELECT o.*, b.name as building_name FROM offices o JOIN buildings b ON b.id=o.building_id WHERE LOWER(o.name)=? LIMIT 1", (place_lower,)).fetchone()
    if office:
        return {"kind": "office", "entity": dict(office)}
    return None


def find_route(origin, destination, db):
    """Route between two named buildings: A* if a path exists, otherwise a straight-line estimate."""
    origin_name = (origin or "").strip().lower()
    destination_name = (destination or "").strip().lower()
    origin_row = db.execute("SELECT * FROM buildings WHERE LOWER(name)=? OR LOWER(short_name)=? LIMIT 1", (origin_name, origin_name)).fetchone()
    dest_row = db.execute("SELECT * FROM buildings WHERE LOWER(name)=? OR LOWER(short_name)=? LIMIT 1", (destination_name, destination_name)).fetchone()
    if not origin_row or not dest_row:
        return None

    result = astar(db, origin_row["id"], dest_row["id"])
    if result:
        return {
            "origin": dict(origin_row), "destination": dict(dest_row), "path": result,
            "method": "astar",
            "instruction": f"Walk from {origin_row['name']} to {dest_row['name']} via the highlighted route.",
        }

    distance_m = round(haversine_distance(origin_row['latitude'], origin_row['longitude'], dest_row['latitude'], dest_row['longitude']))
    return {
        "origin": dict(origin_row), "destination": dict(dest_row),
        "path": {"waypoints": [], "distance_meters": distance_m, "walk_minutes": max(1, round(distance_m / WALK_METERS_PER_MINUTE))},
        "method": "straight_line",
        "instruction": f"Head from {origin_row['name']} to {dest_row['name']}. Approximate walking distance is {distance_m}m.",
    }


def build_route_response(route):
    if not route:
        return "I couldn't find that route from the campus map."
    path = route.get("path") or {}
    dist = path.get("distance_meters") or 0
    minutes = path.get("walk_minutes") or max(1, round(dist / WALK_METERS_PER_MINUTE))
    return f"From {route['origin']['name']} to {route['destination']['name']}: {route['instruction']} Approximate route length: {dist}m, about {minutes} minutes on foot."


# Central chat pipeline: timetable -> rule-based -> deterministic router -> LLM -> offline
def process_chat_request(query, history=None, lat=None, lng=None, weather=None, db=None):
    db_provided = db is not None
    db = db or get_db()
    history = history or []

    response_text = None
    method = None
    matched_building = None
    skip_enrich = False  # LLM responses already have weather baked in via the system prompt
    # Day index for the Plan My Day button; None when no button applies
    plan_button_day = None
    # Building ids for a Plan My Day button built from places typed in the message
    plan_button_stops = None

    try:
        # 0) Inline timetable handling: parse courses typed in chat, store them,
        # and build the day plan when requested
        session_id = get_session_id()
        query_has_timetable = looks_like_inline_timetable(query)
        query_wants_plan = wants_plan_my_day(query)

        # Places named in this message ("from A to B, C and D") take priority over any saved timetable
        listed = parse_listed_stops(query, db) if query_wants_plan and not query_has_timetable else None

        # The timetable text is either in this message or in recent history
        timetable_text_to_parse = query if query_has_timetable else None
        if timetable_text_to_parse is None and query_wants_plan and not listed:
            for past_msg in reversed(history):
                if past_msg.get("role") == "user" and looks_like_inline_timetable(past_msg.get("text", "")):
                    timetable_text_to_parse = past_msg.get("text", "")
                    break

        if timetable_text_to_parse:
            # Shared Gemini to Groq parsing chain
            schedule = parse_timetable_text(timetable_text_to_parse, get_venue_hints(db))

            if schedule and schedule.get("courses"):
                # Assign placeholder times when none were given
                schedule, times_assumed = fill_missing_times(schedule)

                # Replace only the days present in this message
                inserted_count, skipped = store_parsed_schedule(
                    schedule, session_id, db, clear_mode="days_only"
                )

                days_seen = {
                    DAYS_MAP[(c.get("day") or "").strip().lower()]
                    for c in schedule["courses"]
                    if (c.get("day") or "").strip().lower() in DAYS_MAP
                }
                plan_day = next(iter(days_seen)) if len(days_seen) == 1 else datetime.now().weekday()

                if inserted_count == 0:
                    # Reached when no course had a usable day or course code
                    response_text = ("I couldn't make sense of those courses. Try putting the day first "
                                     "and separating each class with a comma, like: "
                                     "Monday: CMP 441 - TLT A, CMP 411 - FSCLR1, CMP 491 - TLT 2B")
                    method = "inline_timetable_parse_failed"
                elif query_wants_plan:
                    # They gave us data AND asked for the plan in the same go
                    plan = build_day_plan(session_id, plan_day, db)
                    response_text = format_day_plan_as_chat_reply(plan, safe_day_name(plan_day), times_assumed)
                    method = "inline_timetable_plan"
                    if plan.get("route"):
                        # A route exists, so offer the Plan My Day button
                        plan_button_day = plan_day
                    else:
                        # No route to build; point to the first stop's building instead
                        stops = plan.get("stops") or []
                        if stops and stops[0].get("building_id"):
                            row = db.execute("SELECT * FROM buildings WHERE id=?", (stops[0]["building_id"],)).fetchone()
                            matched_building = dict(row) if row else None
                else:
                    # Courses saved; no plan requested yet
                    day_label = DAY_NAMES[next(iter(days_seen))] if len(days_seen) == 1 else "your"
                    response_text = (f"Got it — I've saved {inserted_count} course(s) for {day_label}. "
                                     + ("No times given, so I'll assume back-to-back classes in the order you listed. "
                                        if times_assumed else "")
                                     + "Just say \"plan my day\" whenever you want the walking route.")
                    method = "inline_timetable_saved"
                skip_enrich = True  # this reply is already fully self-contained
        elif query_has_timetable:
            # Parsing failed for the current message
            response_text = ("I couldn't read that as a timetable — Gemini and Groq were both "
                                "unable to parse it. Try the Upload timetable button in the chat box instead.")
            method = "inline_timetable_parse_failed"
            skip_enrich = True
        elif listed:
        # The message names its own places
            if len(listed["stop_ids"]) >= 2:
                plan = build_stops_plan(listed["stop_ids"], db)
                response_text = format_stops_plan_as_chat_reply(plan, listed["unmatched"])
                plan_button_stops = listed["stop_ids"]
                method = "listed_stops_plan"
                skip_enrich = True
        elif query_wants_plan:
            # No timetable text supplied; plan from the stored courses
            named_day = extract_named_day(query)
            plan_day = named_day if named_day is not None else datetime.now().weekday()
            plan = build_day_plan(session_id, plan_day, db)

            if plan.get("message") == "No classes found for that day.":
                response_text = (f"You don't have any classes on file for {safe_day_name(plan_day)} yet. "
                                 "You can use the Upload timetable button in the chat box, or just type your classes here "
                                 "like \"Monday CMP 441 - TLT A\" and I'll use those.")
            else:
                response_text = format_day_plan_as_chat_reply(plan, safe_day_name(plan_day))
                if plan.get("route"):
                    plan_button_day = plan_day
                else:
                    stops = plan.get("stops") or []
                    if stops and stops[0].get("building_id"):
                        row = db.execute("SELECT * FROM buildings WHERE id=?", (stops[0]["building_id"],)).fetchone()
                        matched_building = dict(row) if row else None
            method = "plan_my_day_from_stored_data"
            skip_enrich = True

        # 1) Rule-based — reads the live DB directly, zero LLM cost
        if response_text is None:
            try:
                rule_response, rule_building, needs_llm = RuleBasedChatbot().answer(query, db)
                if rule_response and not needs_llm:
                    response_text = rule_response
                    method = "rule_based"
                    matched_building = rule_building
            except Exception as rule_err:
                print(f"Rule-based chatbot error: {rule_err}")

        # 2) Deterministic router — plain regex intent classification, no LLM
        if response_text is None:
            intent_data = RequestRouter().classify(query)
            intent = intent_data.get("intent")

            if intent == "navigation":
                route = find_route(intent_data.get("origin"), intent_data.get("destination"), db)
                if route:
                    response_text = build_route_response(route)
                    method = "deterministic_navigation"
                    matched_building = route["destination"]
            elif intent == "location_lookup":
                lookup = get_location_lookup(db, intent_data.get("place"))
                if lookup:
                    entity = lookup.get("entity") or {}
                    if lookup.get("kind") == "building":
                        response_text = f"{entity.get('name')} is a {entity.get('category', 'campus building')} on campus."
                        matched_building = entity
                    else:
                        response_text = f"{entity.get('name')} is in {entity.get('building_name', 'campus')}."
                        building_row = db.execute("SELECT * FROM buildings WHERE id=?", (entity.get('building_id'),)).fetchone()
                        matched_building = dict(building_row) if building_row else None
                    method = "deterministic_location_lookup"

        # 3) LLM tier — Gemini, then Groq
        if response_text is None:
            context_text = get_cached_context()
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
- When asked whether a hall or space is free, call check_space_availability or find_available_spaces. Never guess. Availability only reflects bookings made through the booking system, so say that, and point users to the booking page to reserve a space.
- Today is {datetime.now():%A, %d %B %Y}. Use it to turn words like "today", "tomorrow" or "Friday" into YYYY-MM-DD dates for the availability tools.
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

            llm_text, provider = get_ai_response(system_prompt, history, query)

            if llm_text is not None:
                response_text = llm_text
                method = f"{provider}_api"
                skip_enrich = True  # weather/location context was already given to the LLM directly
                matched_building = find_building_for_response(response_text, query, db)

        # 4) Offline — keyword fallback, only reached if every tier above misses
        if response_text is None:
            buildings = [dict(b) for b in db.execute("SELECT * FROM buildings").fetchall()]
            offices = [dict(o) for o in db.execute("SELECT o.*, b.name as building_name FROM offices o LEFT JOIN buildings b ON o.building_id=b.id").fetchall()]
            spaces = [dict(s) for s in db.execute("SELECT s.*, b.name as building_name FROM spaces s LEFT JOIN buildings b ON s.building_id=b.id").fetchall()]

            fallback_response, building_ids = fallback_chatbot(query, buildings, offices, spaces)
            matched_building = next((b for b in buildings if b["id"] in building_ids), None) if building_ids else None
            response_text = fallback_response + " *(Offline mode — AI temporarily unavailable)*"
            method = "offline_fallback"
            skip_enrich = True

        final_response = response_text if skip_enrich else enrich_with_dynamic_info(response_text, matched_building, lat, lng, weather)

        return {
            "response": final_response,
            "method": method,
            "matched_building": matched_building,
            "redirect": matched_building is not None,
            "map_url": url_for("map_view", highlight=matched_building["id"]) if matched_building else None,
            "provider": method,
            # Day index (0=Mon..5=Sat) for the Plan My Day button, or null
            "plan_day": plan_button_day,
            "plan_stops": plan_button_stops,
        }
    finally:
        if not db_provided:
            db.close()


def _fallback_text_matches(candidate, query_key, min_len=3):
    """Case-insensitive match between a stored field and the query;
    blank or very short fields never match."""
    key = normalize_venue_key(candidate)
    if not key or len(key) < min_len:
        return False
    return key in query_key or query_key in key


def fallback_chatbot(query, buildings, offices, spaces):
    """
    Keyword-based fallback when no AI model is available.
    Handles the most common query types.
    """
    q = query.lower()
    q_key = normalize_venue_key(query)
    results = []

    # Building lookup
    for b in buildings:
        if _fallback_text_matches(b["name"], q_key) or _fallback_text_matches(b.get("short_name"), q_key):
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
        if _fallback_text_matches(o["name"], q_key) or _fallback_text_matches(o.get("department"), q_key):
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
        if _fallback_text_matches(s["name"], q_key) or _fallback_text_matches(s["space_type"].replace("_", " "), q_key):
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

    if not results:
        # Generic helpful response
        if wants_hall:
            halls = [s for s in spaces if s["space_type"] in ("lecture_hall", "theatre", "hall", "library")][:3]
            if halls:
                names = ", ".join(f"{h['name']} in {h.get('building_name','')}" for h in halls)
                return f"Here are some study/lecture spaces on campus: {names}. Use the map to find them.", [h.get("building_id") for h in halls]
        return "I couldn't find specific information for that. Try searching using only the building name, or check the map directly.", []

    # Build response from results
    if len(results) == 1:
        r = results[0]
        if r["type"] == "building":
            response = f"{r['name']} is a {r['category']} building with {r['floors']} floor(s). {r['description']}"
            if wants_directions:
                response += " You can get directions to it using the directions panel."
        elif r["type"] == "office":
            response = f"{r['name']}"
            if r["department"]:
                response += f" ({r['department']})"
            response += f" is located in {r['building']}, Floor {r['floor']}."
            if r["contact"]:
                response += f" Contact: {r['contact']}."
        elif r["type"] == "space":
            response = f"{r['name']} is a {r['space_type'].replace('_',' ')} in {r['building']}, Floor {r['floor']}."
            if r["capacity"]:
                response += f" Capacity: {r['capacity']}."
    else:
        names = ", ".join(r["name"] for r in results[:4])
        response = f"I found {len(results)} result(s): {names}. Tap on the map markers to see more details."

    building_ids = list(set(r["id"] for r in results if r.get("id")))
    return response, building_ids


# Pages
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


@app.route("/schedule", methods=["GET"])
def schedule():
    return render_template("schedule.html")


@app.route('/ar')
def ar_view():
    return render_template('ar.html')


@app.route('/ar/test')
@admin_required
def ar_test_view():
    """Top-down simulator for the AR navigation logic (no camera or GPS needed)."""
    return render_template('ar_test.html')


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


# Buildings
@app.route("/api/buildings", methods=["GET"])
def api_buildings():
    db = get_db()
    buildings = [dict(b) for b in db.execute("SELECT * FROM buildings ORDER BY name").fetchall()]
    db.close()
    return jsonify(buildings)


@app.route("/api/buildings", methods=["POST"])
@admin_required
def api_add_building():
    global _campus_context_dirty
    _campus_context_dirty = True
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
    global _campus_context_dirty
    _campus_context_dirty = True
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
    global _campus_context_dirty
    _campus_context_dirty = True
    db = get_db()
    db.execute("DELETE FROM buildings WHERE id=?", (bid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})


# Directions and multi-stop routes
@app.route("/api/directions", methods=["GET"])
def api_directions():
    from_id = request.args.get("from", type=int)
    to_id = request.args.get("to", type=int)
    if not from_id or not to_id:
        return jsonify({"error": "Provide from and to building IDs"}), 400

    db = get_db()
    frm = db.execute("SELECT * FROM buildings WHERE id=?", (from_id,)).fetchone()
    to = db.execute("SELECT * FROM buildings WHERE id=?", (to_id,)).fetchone()

    if not frm or not to:
        db.close()
        return jsonify({"error": "Building not found"}), 404

    # Try A* first: works when path nodes are mapped for both buildings
    try:
        result = astar(db, from_id, to_id)
    except Exception as e:
        print(f"A* error: {e}")
        result = None

    if result:
        route_steps = build_turn_by_turn(result["waypoints"], to["name"], db, start_name=frm["name"])
        db.close()
        return jsonify({
            "from": dict(frm),
            "to": dict(to),
            "waypoints": result["waypoints"],
            "steps": route_steps,
            "distance_meters": result["distance_meters"],
            "walk_minutes": result["walk_minutes"],
            "instruction": f"Follow the highlighted path from {frm['name']} to {to['name']}.",
            "landmarks": None,
            "method": "astar"  # so the frontend knows it's a real path
        })

    # Fallback: straight line, used when no path nodes are mapped yet
    distance_m = round(haversine_distance(frm["latitude"], frm["longitude"], to["latitude"], to["longitude"]))
    walk_min = round(distance_m / WALK_METERS_PER_MINUTE)

    route_steps = build_turn_by_turn(
        [
            {"lat": frm["latitude"], "lng": frm["longitude"]},
            {"lat": to["latitude"], "lng": to["longitude"]}
        ],
        to["name"],
        db,
        start_name=frm["name"]
    )
    db.close()
    return jsonify({
        "from": dict(frm),
        "to": dict(to),
        "waypoints": [],
        "steps": route_steps,
        "distance_meters": distance_m,
        "walk_minutes": walk_min,
        "instruction": f"No mapped path found, use the straight line as a guide. Head from {frm['name']} toward {to['name']}. Approximately {distance_m}m, {walk_min} minute walk.",
        "landmarks": None,
        "method": "straight_line"
    })


def chain_stops(db, stops):
    """Routes through a list of building ids in order, one A* segment per consecutive pair."""
    segments = []
    total_distance = 0
    total_minutes = 0
    all_waypoints = []

    for i in range(len(stops) - 1):
        result = astar(db, stops[i], stops[i + 1])
        from_b = db.execute("SELECT * FROM buildings WHERE id=?", (stops[i],)).fetchone()
        to_b = db.execute("SELECT * FROM buildings WHERE id=?", (stops[i + 1],)).fetchone()

        if result:
            segments.append({
                "from": dict(from_b),
                "to": dict(to_b),
                "waypoints": result["waypoints"],
                "steps": build_turn_by_turn(result["waypoints"], to_b["name"], db, start_name=from_b["name"]),
                "distance_meters": result["distance_meters"],
                "walk_minutes": result["walk_minutes"],
                "method": "astar"
            })
            all_waypoints.extend(result["waypoints"])
            total_distance += result["distance_meters"]
            total_minutes += result["walk_minutes"]
        else:
            # Straight-line fallback
            dist = round(haversine_distance(from_b["latitude"], from_b["longitude"], to_b["latitude"], to_b["longitude"]))
            mins = round(dist / WALK_METERS_PER_MINUTE)
            fallback_waypoints = [
                {"lat": from_b["latitude"], "lng": from_b["longitude"]},
                {"lat": to_b["latitude"], "lng": to_b["longitude"]}
            ]
            segments.append({
                "from": dict(from_b),
                "to": dict(to_b),
                "waypoints": fallback_waypoints,
                "steps": build_turn_by_turn(fallback_waypoints, to_b["name"], db, start_name=from_b["name"]),
                "distance_meters": dist,
                "walk_minutes": mins,
                "method": "straight_line"
            })
            total_distance += dist
            total_minutes += mins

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


# Plan My Day
def find_nearby_rest_point(db, building_id, excluded_building_ids, radius=300):
    """Nearest 'facility' building within `radius` meters, excluding the given building ids."""
    origin = db.execute(
        "SELECT latitude, longitude FROM buildings WHERE id=?",
        (building_id,)
    ).fetchone()
    if not origin:
        return None

    excluded_building_ids = set(excluded_building_ids)
    candidates = db.execute("""
        SELECT id, name, category, latitude, longitude
        FROM buildings
        WHERE LOWER(category) = 'facility'
        ORDER BY id
    """).fetchall()

    nearest = None
    for row in candidates:
        if row["id"] in excluded_building_ids:
            continue
        distance = haversine_distance(
            origin["latitude"], origin["longitude"],
            row["latitude"], row["longitude"]
        )
        if distance > radius:
            continue

        candidate = dict(row)
        candidate["distance_meters"] = round(distance)
        if nearest is None or candidate["distance_meters"] < nearest["distance_meters"]:
            nearest = candidate

    return nearest


def build_day_plan(session_id, day, db, include_rest_points=False):
    """
    Returns the same dict shape the /api/routes/plan-day endpoint returns:
    {day, stops, skipped, route, nearby_per_stop, breaks, total_steps,
     total_calories, message (only set when there's nothing to route)}.
    Does NOT close `db` — that's the caller's responsibility.
    """
    classes = db.execute("""
        SELECT * FROM timetables
        WHERE session_id = ? AND day_of_week = ?
        ORDER BY start_time
    """, (session_id, day)).fetchall()

    if not classes:
        return {
            "day": day, "stops": [], "skipped": [], "route": None,
            "nearby_per_stop": [], "breaks": [],
            "total_steps": 0, "total_calories": 0,
            "message": "No classes found for that day."
        }

    resolved_classes = []
    resolved_class_positions = []
    stop_ids = []
    skipped = []

    for class_position, c in enumerate(classes):
        c = dict(c)
        building_id = c["building_id"]

        # Retry venue matching for rows saved without a building
        if building_id is None and c.get("venue"):
            retry_id = get_building_id_from_venue(c["venue"], db)
            if retry_id is not None:
                db.execute("UPDATE timetables SET building_id=? WHERE id=?", (retry_id, c["id"]))
                db.commit()
                c["building_id"] = building_id = retry_id

        if building_id is None:
            skipped.append({"course_code": c["course_code"], "venue": c.get("venue", "")})
            continue

        resolved_classes.append(c)
        resolved_class_positions.append(class_position)
        if not stop_ids or stop_ids[-1] != building_id:
            stop_ids.append(building_id)

    distinct_buildings = len(set(stop_ids))
    rest_points_by_pair = {}
    rest_points = []
    route_stop_ids = list(stop_ids)

    if include_rest_points:
        route_stop_ids = []
        seen_rest_point_ids = set()

        for i, current in enumerate(resolved_classes):
            current_id = current["building_id"]
            if not route_stop_ids or route_stop_ids[-1] != current_id:
                route_stop_ids.append(current_id)

            if i == len(resolved_classes) - 1:
                continue
            if resolved_class_positions[i + 1] != resolved_class_positions[i] + 1:
                continue

            nxt = resolved_classes[i + 1]
            try:
                curr_end = datetime.strptime(current["end_time"], "%H:%M")
                next_start = datetime.strptime(nxt["start_time"], "%H:%M")
                gap_minutes = int((next_start - curr_end).total_seconds() / 60)
            except (ValueError, TypeError):
                continue

            if gap_minutes < 30:
                continue

            rest_point = find_nearby_rest_point(
                db,
                current_id,
                {current_id, nxt["building_id"]}
            )
            if not rest_point:
                continue

            rest_points_by_pair[i] = rest_point
            route_stop_ids.append(rest_point["id"])
            if rest_point["id"] not in seen_rest_point_ids:
                rest_points.append(rest_point)
                seen_rest_point_ids.add(rest_point["id"])

    effective_stop_ids = route_stop_ids if include_rest_points else stop_ids

    if len(stop_ids) < 2:
        if not resolved_classes:
            # List the venues that could not be matched
            unmatched = sorted({sk["venue"] for sk in skipped if sk.get("venue")})
            listed = f" ({', '.join(unmatched)})" if unmatched else ""
            message = f"Couldn't match those venues{listed} to a known location. An admin may need to add them."
        elif distinct_buildings <= 1 and len(resolved_classes) == 1:
            message = "Just one class that day — nothing to build a route for."
        elif distinct_buildings <= 1:
            b = db.execute("SELECT name FROM buildings WHERE id=?", (stop_ids[0],)).fetchone()
            building_name = b["name"] if b else "the same building"
            message = f"All {len(resolved_classes)} of those classes are in {building_name} — no walking route needed."
        else:
            message = "Not enough distinct locations that day to build a route."

        return {
            "day": day, "stops": resolved_classes, "skipped": skipped, "route": None,
            "nearby_per_stop": [], "breaks": [],
            "total_steps": 0, "total_calories": 0,
            "class_stop_ids": stop_ids,
            "route_stop_ids": route_stop_ids,
            "rest_points": rest_points,
            "rest_point_ids": [point["id"] for point in rest_points],
            "message": message
        }

    route = chain_stops(db, effective_stop_ids)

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

    # Break detection: gaps of 30+ minutes between consecutive classes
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

        if gap_minutes >= 30:
            nearby_entry = nearby_by_building.get(current["building_id"])
            nearest_facility = None
            if nearby_entry and nearby_entry["facilities"]:
                nearest_facility = nearby_entry["facilities"][0]

            break_info = {
                "after_course": current["course_code"],
                "gap_minutes": gap_minutes,
                "building_id": current["building_id"],
                "building_name": nearby_entry["building_name"] if nearby_entry else None,
                "nearest_facility": nearest_facility
            }
            if include_rest_points:
                break_info["rest_point"] = rest_points_by_pair.get(i)
            breaks.append(break_info)

    total_steps = round(route["total_distance_meters"] / 0.762)
    total_calories = round(total_steps * 0.04)

    return {
        "day": day,
        "stops": resolved_classes,
        "skipped": skipped,
        "route": route,
        "nearby_per_stop": nearby_per_stop,
        "breaks": breaks,
        "total_steps": total_steps,
        "total_calories": total_calories,
        "class_stop_ids": stop_ids,
        "route_stop_ids": route_stop_ids,
        "rest_points": rest_points,
        "rest_point_ids": [point["id"] for point in rest_points]
    }


@app.route("/api/routes/plan-day", methods=["GET"])
def plan_my_day():
    session_id = get_session_id()
    day = request.args.get("day", type=int)
    if day is None:
        day = datetime.now().weekday()

    db = get_db()
    try:
        plan = build_day_plan(session_id, day, db, include_rest_points=True)
        return jsonify(plan)
    except Exception as e:
        print(f"Plan-day error: {e}")
        return jsonify({"error": str(e)}), 500
    finally:
        db.close()

@app.route("/api/routes/plan-stops", methods=["GET"])
def plan_stops():
    """Plan My Day for an explicit list of building ids, e.g. ?stops=3,7,12."""
    try:
        stop_ids = [int(s) for s in request.args.get("stops", "").split(",") if s.strip()]
    except ValueError:
        return jsonify({"error": "stops must be a comma-separated list of building ids"}), 400
    if not 2 <= len(stop_ids) <= 10:
        return jsonify({"error": "Provide between 2 and 10 stops"}), 400

    db = get_db()
    try:
        placeholders = ",".join("?" * len(set(stop_ids)))
        found = db.execute(f"SELECT COUNT(*) FROM buildings WHERE id IN ({placeholders})", list(set(stop_ids))).fetchone()[0]
        if found != len(set(stop_ids)):
            return jsonify({"error": "One or more buildings were not found"}), 404
        return jsonify(build_stops_plan(stop_ids, db))
    except Exception as e:
        print(f"Plan-stops error: {e}")
        return jsonify({"error": str(e)}), 500
    finally:
        db.close()

# Spaces and offices
@app.route("/api/spaces/nearby", methods=["GET"])
def spaces_nearby_route():
    lat = request.args.get("lat", type=float)
    lng = request.args.get("lng", type=float)
    type_filter = request.args.get("type", "")  # lecture_hall, lab, library etc

    if not lat or not lng:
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
        s["distance_meters"] = round(haversine_distance(lat, lng, s["latitude"], s["longitude"]))

    spaces.sort(key=lambda x: x["distance_meters"])
    return jsonify(spaces[:10])  # nearest 10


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
    fields = ["building_id", "name", "short_code", "space_type", "floor", "capacity", "description"]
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
    fields = ["building_id", "name", "short_code", "department", "floor", "contact", "description"]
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


# Saved routes (admin-curated directions)
@app.route("/api/routes", methods=["POST"])
@admin_required
def api_add_route():
    data = request.get_json()
    required = ["from_building_id", "to_building_id", "waypoints"]
    if not all(k in data for k in required):
        return jsonify({"error": "from_building_id, to_building_id and waypoints are required"}), 400
    try:
        db = get_db()
        # Replace any existing route between the same buildings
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


# Bookings
@app.route("/api/booking/auth", methods=["POST"])
def booking_auth():
    data = request.get_json() or {}
    if data.get("password", "") == BOOKING_PASSWORD:
        session['booking_authenticated'] = True
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Incorrect password"}), 401


@app.route("/api/booking/status", methods=["GET"])
def booking_status():
    return jsonify({"authenticated": bool(session.get('booking_authenticated'))})


@app.route("/api/bookings", methods=["POST"])
@booking_required
def add_bookings():
    data = request.get_json()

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
        db = get_db()

        # Conflict check: two bookings overlap if existing.start < new.end AND existing.end > new.start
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


# Path network (admin): nodes and edges used by A*
@app.route("/api/path/nodes", methods=["GET"])
@admin_required
def get_path_nodes():
    db = get_db()
    nodes = [dict(n) for n in db.execute("""
        SELECT n.*, b.name as building_name
        FROM path_nodes n
        LEFT JOIN buildings b ON b.id = n.building_id
    """).fetchall()]
    db.close()
    return jsonify(nodes)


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


@app.route("/api/path/nodes/<int:nid>", methods=["DELETE"])
@admin_required
def delete_path_node(nid):
    db = get_db()
    db.execute("DELETE FROM path_nodes WHERE id=?", (nid,))  # edges are removed by ON DELETE CASCADE
    db.commit()
    db.close()
    return jsonify({"deleted": True})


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


@app.route("/api/path/edges", methods=["POST"])
@admin_required
def add_path_edge():
    data = request.get_json()
    from_id = int(data["from_node_id"])
    to_id = int(data["to_node_id"])

    # The edge weight (the g cost in A*) is the Haversine distance between its nodes
    db = get_db()
    fn = db.execute("SELECT * FROM path_nodes WHERE id=?", (from_id,)).fetchone()
    tn = db.execute("SELECT * FROM path_nodes WHERE id=?", (to_id,)).fetchone()

    distance = round(haversine_distance(fn["latitude"], fn["longitude"], tn["latitude"], tn["longitude"]), 2)

    cur = db.execute(
        "INSERT INTO path_edges (from_node_id, to_node_id, distance_meters) VALUES (?,?,?)",
        (from_id, to_id, distance)
    )
    db.commit()
    edge = dict(db.execute("SELECT * FROM path_edges WHERE id=?", (cur.lastrowid,)).fetchone())
    db.close()
    return jsonify(edge), 201


@app.route("/api/path/edges/<int:eid>", methods=["DELETE"])
@admin_required
def delete_path_edge(eid):
    db = get_db()
    db.execute("DELETE FROM path_edges WHERE id=?", (eid,))
    db.commit()
    db.close()
    return jsonify({"deleted": True})


# A* search
MAX_SNAP_METERS = 250


def get_building_node(db, building_id):
    """The path node that represents a building in the graph (its 'door')."""
    return db.execute(
        "SELECT * FROM path_nodes WHERE building_id=? AND node_type='building'",
        (building_id,)
    ).fetchone()


def nearest_path_node(db, lat, lng, max_distance=None):
    """
    Closest *connected* path node to a GPS point, or None.

    Only nodes that have at least one walkable edge are considered. An isolated
    node can never be part of a route, so snapping to it would make A* fail.
    """
    rows = db.execute("""
        SELECT * FROM path_nodes
        WHERE id IN (
            SELECT from_node_id FROM path_edges WHERE walkable=1
            UNION
            SELECT to_node_id   FROM path_edges WHERE walkable=1
        )
    """).fetchall()

    best, best_distance = None, float("inf")
    for row in rows:
        d = haversine_distance(lat, lng, row["latitude"], row["longitude"])
        if d < best_distance:
            best, best_distance = row, d

    if best is None:
        return None
    if max_distance is not None and best_distance > max_distance:
        return None
    return best


def astar_nodes(db, start_id, end_id):
    """
    A* pathfinding between two path NODES (by node id).

    - f(n) = g(n) + h(n)
    - g(n) = actual distance from start to node n
    - h(n) = heuristic: straight line (Haversine) distance from n to the destination
    - The node with the lowest f is always expanded first (priority queue)

    Returns the ordered list of nodes to walk through. Every waypoint carries
    the node id and name as well as lat/lng, because the AR view needs to know
    which node is "next" (extra keys are harmless to the map, which only reads
    lat/lng).
    """
    # Load the whole graph into memory as an adjacency list:
    # graph[node_id] = [(neighbour_id, distance), ...]
    all_nodes = {n["id"]: dict(n) for n in db.execute("SELECT * FROM path_nodes").fetchall()}
    if start_id not in all_nodes or end_id not in all_nodes:
        return None

    graph = {}
    for e in db.execute("SELECT * FROM path_edges WHERE walkable=1").fetchall():
        if e["from_node_id"] in all_nodes and e["to_node_id"] in all_nodes:
            graph.setdefault(e["from_node_id"], []).append((e["to_node_id"], e["distance_meters"]))
            graph.setdefault(e["to_node_id"], []).append((e["from_node_id"], e["distance_meters"]))

    # Admissible heuristic: you can never walk less than a straight line
    goal = all_nodes[end_id]

    def heuristic(node_id):
        n = all_nodes[node_id]
        return haversine_distance(n["latitude"], n["longitude"], goal["latitude"], goal["longitude"])

    # open_set entries are (f_score, g_score, node_id)
    open_set = [(heuristic(start_id), 0, start_id)]
    g_score = {start_id: 0}   # best known distance from start to each node
    came_from = {}            # used to rebuild the path
    closed_set = set()        # nodes already fully evaluated

    while open_set:
        f, g, current = heapq.heappop(open_set)

        if current in closed_set:
            continue
        closed_set.add(current)

        if current == end_id:
            path = []
            while current in came_from:
                path.append(current)
                current = came_from[current]
            path.append(start_id)
            path.reverse()  # the path was built backwards

            waypoints = [
                {
                    "lat": all_nodes[n]["latitude"],
                    "lng": all_nodes[n]["longitude"],
                    "id": n,
                    "name": all_nodes[n]["name"] or "",
                }
                for n in path
            ]
            total_distance = g_score[end_id]
            return {
                "waypoints": waypoints,
                "distance_meters": round(total_distance),
                "walk_minutes": round(total_distance / WALK_METERS_PER_MINUTE)
            }

        for neighbour_id, edge_weight in graph.get(current, []):
            if neighbour_id in closed_set:
                continue

            tentative_g = g + edge_weight

            # Only update if this path to the neighbour is better than what we knew
            if tentative_g < g_score.get(neighbour_id, float('inf')):
                came_from[neighbour_id] = current
                g_score[neighbour_id] = tentative_g
                heapq.heappush(open_set, (tentative_g + heuristic(neighbour_id), tentative_g, neighbour_id))

    # No path found: the graph might not be fully connected
    return None


def astar(db, from_building_id, to_building_id):
    """A* between two buildings."""
    start = get_building_node(db, from_building_id)
    end = get_building_node(db, to_building_id)

    if not start or not end:
        return None  # No nodes mapped for these buildings yet

    return astar_nodes(db, start["id"], end["id"])


def astar_from_point(db, lat, lng, to_building_id):
    """
    A* from an arbitrary GPS point (the user's live location) to a building.

    The user is not standing on a node, so we first snap them to the nearest
    connected path node, then run normal A* from that node. The snap distance
    is added to the total so the distance shown to the user stays honest.
    Returns None if the point is too far from the network or no path exists.
    """
    end = get_building_node(db, to_building_id)
    if not end:
        return None

    start = nearest_path_node(db, lat, lng, max_distance=MAX_SNAP_METERS)
    if not start:
        return None

    result = astar_nodes(db, start["id"], end["id"])
    if not result:
        return None

    snap = haversine_distance(lat, lng, start["latitude"], start["longitude"])
    result["snap_distance_meters"] = round(snap)
    result["distance_meters"] += round(snap)
    result["walk_minutes"] = round(result["distance_meters"] / WALK_METERS_PER_MINUTE)
    return result


# Turn-by-turn directions
LANDMARK_RADIUS_METERS = 40
STRAIGHT_THRESHOLD_DEGREES = 20
MIN_SEGMENT_METERS = 3

TURN_LABELS = {
    "slight_left": "Take a slight left",
    "left": "Turn left",
    "sharp_left": "Turn sharp left",
    "slight_right": "Take a slight right",
    "right": "Turn right",
    "sharp_right": "Turn sharp right",
}


def bearing_degrees(lat1, lon1, lat2, lon2):
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    delta_lon = math.radians(lon2 - lon1)
    y = math.sin(delta_lon) * math.cos(phi2)
    x = (math.cos(phi1) * math.sin(phi2)
         - math.sin(phi1) * math.cos(phi2) * math.cos(delta_lon))
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def classify_turn(previous_bearing, next_bearing):
    delta = (next_bearing - previous_bearing + 540) % 360 - 180
    magnitude = abs(delta)
    if magnitude < STRAIGHT_THRESHOLD_DEGREES:
        return "straight"
    side = "right" if delta > 0 else "left"
    if magnitude < 60:
        return f"slight_{side}"
    if magnitude < 120:
        return side
    return f"sharp_{side}"


def get_reference_points(db):
    """Named places used to describe turns: every building plus landmark path nodes."""
    points = [
        {"name": row["name"], "latitude": row["latitude"], "longitude": row["longitude"]}
        for row in db.execute("SELECT name, latitude, longitude FROM buildings").fetchall()
    ]
    points += [
        {"name": row["name"], "latitude": row["latitude"], "longitude": row["longitude"]}
        for row in db.execute("""
            SELECT name, latitude, longitude FROM path_nodes
            WHERE node_type = 'landmark' AND name IS NOT NULL AND name != ''
        """).fetchall()
    ]
    return points


def nearest_reference(points, lat, lng, exclude=(), radius=LANDMARK_RADIUS_METERS):
    best, best_distance = None, radius
    for point in points:
        if point["name"] in exclude:
            continue
        distance = haversine_distance(lat, lng, point["latitude"], point["longitude"])
        if distance <= best_distance:
            best, best_distance = point, distance
    return best


def build_turn_by_turn(waypoints, destination_name, db, start_name=None):
    """
    Converts an ordered list of {lat, lng} waypoints into turn-by-turn steps.
    Each step is the instruction at a point plus the distance walked until the
    next step. The last step is the arrival.
    """
    points = []
    for w in waypoints:
        lat, lng = w.get("lat", w.get("latitude")), w.get("lng", w.get("longitude"))
        if points and haversine_distance(points[-1][0], points[-1][1], lat, lng) < MIN_SEGMENT_METERS:
            continue
        points.append((lat, lng))

    if len(points) < 2:
        return []

    references = get_reference_points(db)
    exclude = {name for name in (destination_name, start_name) if name}
    last = len(points) - 1

    bearings = [bearing_degrees(*points[i], *points[i + 1]) for i in range(last)]
    lengths = [haversine_distance(*points[i], *points[i + 1]) for i in range(last)]

    turn_indexes = [0]
    for i in range(1, last):
        if classify_turn(bearings[i - 1], bearings[i]) != "straight":
            turn_indexes.append(i)
    turn_indexes.append(last)

    steps = []
    for k in range(len(turn_indexes) - 1):
        a, b = turn_indexes[k], turn_indexes[k + 1]
        leg_distance = round(sum(lengths[a:b]))

        if k == 0:
            maneuver = "depart"
            if b == last:
                target = destination_name
            else:
                near_end = nearest_reference(references, *points[b], exclude=exclude)
                target = near_end["name"] if near_end else None
            text = "Go straight" + (f" toward {target}" if target else "")
        else:
            maneuver = classify_turn(bearings[a - 1], bearings[a])
            near = nearest_reference(references, *points[a], exclude=exclude)
            text = TURN_LABELS[maneuver] + (f" at {near['name']}" if near else "")

        note = None
        if leg_distance >= 100:
            for j in range(a + 1, b):
                passed = nearest_reference(references, *points[j], exclude=exclude)
                if not passed:
                    continue
                if haversine_distance(*points[j], passed["latitude"], passed["longitude"]) < 10:
                    note = f"Pass {passed['name']}"
                    break
                to_landmark = bearing_degrees(*points[j], passed["latitude"], passed["longitude"])
                delta = (to_landmark - bearings[j] + 540) % 360 - 180
                if 20 < abs(delta) < 160:
                    note = f"Pass {passed['name']} on your {'right' if delta > 0 else 'left'}"
                    break

        steps.append({
            "maneuver": maneuver,
            "instruction": text,
            "note": note,
            "distance_m": leg_distance,
            "lat": points[a][0],
            "lng": points[a][1],
        })

    steps.append({
        "maneuver": "arrive",
        "instruction": f"Arrive at {destination_name}",
        "note": None,
        "distance_m": 0,
        "lat": points[last][0],
        "lng": points[last][1],
    })
    return steps


@app.route("/api/directions/from-point", methods=["GET"])
def api_directions_from_point():
    """Route from the user's GPS position to a building (used by map + AR)."""
    lat = request.args.get("lat", type=float)
    lng = request.args.get("lng", type=float)
    to_id = request.args.get("to", type=int)

    if lat is None or lng is None or not to_id:
        return jsonify({"error": "Provide lat, lng and to (building id)"}), 400
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        return jsonify({"error": "lat/lng out of range"}), 400

    db = get_db()
    to = db.execute("SELECT * FROM buildings WHERE id=?", (to_id,)).fetchone()
    if not to:
        db.close()
        return jsonify({"error": "Building not found"}), 404

    try:
        result = astar_from_point(db, lat, lng, to_id)
    except Exception as e:
        print(f"A* from-point error: {e}")
        result = None

    start = {"lat": lat, "lng": lng}
    if result:
        steps = build_turn_by_turn([start] + result["waypoints"], to["name"], db)
    else:
        steps = build_turn_by_turn(
            [start, {"lat": to["latitude"], "lng": to["longitude"]}], to["name"], db
        )
    db.close()

    if result:
        return jsonify({
            "to": dict(to),
            "waypoints": result["waypoints"],
            "distance_meters": result["distance_meters"],
            "walk_minutes": result["walk_minutes"],
            "snap_distance_meters": result["snap_distance_meters"],
            "instruction": f"Follow the highlighted path to {to['name']}.",
            "steps": steps,
            "method": "astar",
        })

    # Fallback: no mapped path (or the user is far from the network)
    distance_m = round(haversine_distance(lat, lng, to["latitude"], to["longitude"]))
    return jsonify({
        "to": dict(to),
        "waypoints": [],
        "distance_meters": distance_m,
        "walk_minutes": max(1, round(distance_m / WALK_METERS_PER_MINUTE)),
        "snap_distance_meters": None,
        "instruction": f"No mapped path found. Head straight toward {to['name']}.",
        "steps": steps,
        "method": "straight_line",
    })


# Activity feed
@app.route("/api/activity", methods=["GET"])
def api_activity():
    db = get_db()
    items = []

    # Last 4 buildings added
    for b in db.execute("SELECT name, created_at FROM buildings ORDER BY created_at DESC LIMIT 4").fetchall():
        items.append({"type": "building", "text": f"{b['name']} added", "time": b["created_at"]})

    # Last 3 offices
    for o in db.execute("SELECT o.name, b.name as bname, o.created_at FROM offices o JOIN buildings b ON b.id=o.building_id ORDER BY o.created_at DESC LIMIT 3").fetchall():
        items.append({"type": "office", "text": f"{o['name']} added to {o['bname']}", "time": o["created_at"]})

    # Last 3 spaces
    for s in db.execute("SELECT s.name, b.name as bname, s.created_at FROM spaces s JOIN buildings b ON b.id=s.building_id ORDER BY s.created_at DESC LIMIT 3").fetchall():
        items.append({"type": "space", "text": f"{s['name']} added to {s['bname']}", "time": s["created_at"]})

    items.sort(key=lambda x: x["time"] or "", reverse=True)
    db.close()
    return jsonify(items[:10])


if __name__ == "__main__":
    init_db()
    app.run(debug=True, port=5000, host="0.0.0.0")