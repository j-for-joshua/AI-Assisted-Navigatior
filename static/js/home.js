/* Campus Navigator Home — chat logic */

const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const chatMessages = document.getElementById('chatMessages');
const inputBtn = document.getElementById('input-btn');

let currentBuilding = null;
let selectedFile = null;
let chatHistory = [];

// NEW: the visible conversation, persisted to sessionStorage so it survives
// navigating to another page (map/schedule/ar) and back. sessionStorage is
// scoped to this one tab and clears only when the tab closes -- exactly
// "still in the same session", unlike chatHistory (a plain JS array) which
// used to vanish the instant the page unloaded, which is why going back to
// the homepage after clicking "View on Map" always showed an empty chat.
const CHAT_STATE_KEY = 'moaum_chat_state';
let chatLog = []; // [{role, html, actions}] -- actions are plain data, never closures

function saveChatState() {
  try {
    // Keep more visual history than the 12-turn AI context cap below, but
    // still bounded so a very long session can't grow sessionStorage forever.
    const trimmedLog = chatLog.slice(-60);
    sessionStorage.setItem(CHAT_STATE_KEY, JSON.stringify({ chatLog: trimmedLog, chatHistory }));
  } catch (e) {
    console.error('Could not save chat state:', e); // e.g. storage disabled/full -- chat still works, just won't persist
  }
}

// NEW: every action button used to be built as a live onClick closure
// (`onClick: () => window.location.href = ...`), which can't be saved to
// sessionStorage or rebuilt after a reload -- functions aren't serializable.
// Buttons are now described as plain data ({type, ...params}) and this one
// dispatcher performs the actual behavior, whether the message was just
// created or restored from a previous page.
async function runAction(action) {
  switch (action.type) {
    case 'navigate':
      window.location.href = action.url;
      break;
    case 'directions': {
      // Always use FRESH location at click time rather than whatever was
      // captured when the message first appeared -- more accurate anyway,
      // and the only option once that original closure can't be restored.
      let coords = null;
      try { coords = await getUserLocation(); } catch (e) { coords = null; }
      const url = new URL(action.url, window.location.origin);
      if (coords) {
        url.searchParams.set('fromlat', coords.lat);
        url.searchParams.set('fromlng', coords.lng);
      }
      window.location.href = url.pathname + url.search;
      break;
    }
    case 'planMyDay':
      planMyDay(action.day ?? null, { notify: action.notify !== false });
      break;
  }
}

// Load stats
async function loadStats() {
  try {
    const [buildings, spaces, offices] = await Promise.all([
      fetch('/api/buildings').then(r => {
        if (!r.ok) throw new Error('buildings failed');
        return r.json();
      }),
      fetch('/api/spaces').then(r => {
        if (!r.ok) throw new Error('spaces failed');
        return r.json();
      }),
      fetch('/api/offices').then(r => {
        if (!r.ok) throw new Error('offices failed');
        return r.json();
      }),
    ]);
    animateCount('statBuildings', buildings.length);
    animateCount('statSpaces', spaces.length);
    animateCount('statOffices', offices.length);
  } catch (e) {
    console.error('Stats load failed:', e);
    // Retry once after 1 second
    setTimeout(loadStats, 1000);
  }
}
loadStats();

function animateCount(id, target) {
  const el = document.getElementById(id);
  if (!el) return;
  let current = 0;
  const step = Math.ceil(target / 20);
  const timer = setInterval(() => {
    current = Math.min(current + step, target);
    el.textContent = current;
    if (current >= target) clearInterval(timer);
  }, 40);
}

// Messages
// CHANGED: `actions` is now [{label, type, ...params}] (plain, serializable
// data) instead of [{label, onClick}] (a live closure). Buttons are wired up
// here via runAction() so the exact same code path renders a fresh message
// and a message being restored from sessionStorage on page load.
// `record` (default true) controls whether this call gets added to chatLog +
// persisted -- false is used only when REPLAYING saved messages on load, so
// restoring the chat doesn't re-append duplicate copies of itself.
function addMessage(role, html, actions = [], record = true) {
  const greeting = document.getElementById('aiGreeting');
  const input = document.getElementById('inputArea')
  if (greeting) {
    greeting.classList.add('hidden');
    input.classList.add('bottom');
  }
  
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;


  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = html;

  if (actions.length) {
    const act = document.createElement('div');
    act.className = 'msg-actions';
    actions.forEach((action) => {
      const btn = document.createElement('button');
      btn.className = 'msg-action-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', (e) => {
        e.currentTarget.disabled = true; // CHANGED: was only done for some buttons individually; now universal
        runAction(action);
      });
      act.appendChild(btn);
    });
    bubble.appendChild(act);
  }

  wrap.appendChild(bubble);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  if (record) {
    chatLog.push({ role, html, actions });
    saveChatState();
  }

  return wrap;
}

// NEW: runs once when the page loads. Restores the conversation saved by
// saveChatState() -- this is the actual fix for chats disappearing when you
// navigate to another page (map/schedule/ar) and come back. `record = false`
// on every replayed call is essential: without it, each restored message
// would immediately re-push itself onto chatLog, duplicating the whole
// conversation every time the page loads.
let hasRestoredChatState = false; // NEW: guards against double-rendering if this is ever called more than once on one page load

function restoreChatState() {
  if (hasRestoredChatState) return;
  hasRestoredChatState = true;

  let saved = null;
  try {
    const raw = sessionStorage.getItem(CHAT_STATE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (e) {
    console.error('Could not restore chat state:', e);
  }
  if (!saved) return;

  chatHistory = Array.isArray(saved.chatHistory) ? saved.chatHistory : [];
  (saved.chatLog || []).forEach(m => addMessage(m.role, m.html, m.actions || [], false));
  chatLog = saved.chatLog || []; // restore the backing array itself, not just the DOM
}
restoreChatState();

// ---------------------------------------------------------------------------
// Typing indicator with rotating status messages
// ---------------------------------------------------------------------------
let typingTimer = null;

// Pick status messages that fit what the user asked, so the wait feels purposeful.
function getTypingSteps(query = '') {
  const q = query.toLowerCase();
  const steps = ['Thinking'];

  if (/(office|department|hod|dean|contact|lecturer)/.test(q)) {
    steps.push('Checking the database', 'Looking up the office');
  } else if (/(near|close|around|nearby)/.test(q)) {
    steps.push('Checking where you are', 'Looking for places nearby');
  } else if (/(where|find|locate|direction|how do i get|go to|building|hall|theatre|lab|library)/.test(q)) {
    steps.push('Checking the database', 'Looking for the building');
  } else {
    steps.push('Checking the database', 'Looking for the best answer');
  }

  steps.push('Putting it together');
  return steps;
}

function addTyping(query = '', customSteps = null) {
  removeTyping(); // never stack two indicators

  const steps = customSteps || getTypingSteps(query);

  const wrap = document.createElement('div');
  wrap.className = 'msg bot';
  wrap.id = 'typingIndicator';

  const row = document.createElement('div');
  row.className = 'typing-row';

  const dots = document.createElement('div');
  dots.className = 'typing-dots';
  dots.innerHTML = '<span></span><span></span><span></span>';

  const label = document.createElement('span');
  label.className = 'typing-label';
  label.setAttribute('aria-live', 'polite');
  label.textContent = steps[0] + '…';

  row.appendChild(dots);
  row.appendChild(label);
  wrap.appendChild(row);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  const startedAt = Date.now();
  let i = 0;

  const setLabel = (text) => {
    label.classList.add('fade');
    setTimeout(() => {
      label.textContent = text + '…';
      label.classList.remove('fade');
    }, 350);
  };

  typingTimer = setInterval(() => {
    const elapsed = Date.now() - startedAt;

    // The server switches to a backup AI after ~7s, so tell the user we're still on it.
    if (elapsed > 10000) {
      setLabel('Still working, trying another route');
      return;
    }

    if (i < steps.length - 1) {
      i += 1;
      setLabel(steps[i]);
    }
  }, 1800);

  return wrap;
}

function removeTyping() {
  if (typingTimer) {
    clearInterval(typingTimer);
    typingTimer = null;
  }
  const t = document.getElementById('typingIndicator');
  if (t) t.remove();
}

function parseMarkdown(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>');
}

function getUserLocation() {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude
        });
      },
      (error) => {
        reject(error);
      }
    );
  });
}
// Send regular query
async function sendQuery(query) {
  if (!query.trim()) return;
  chatInput.value = '';
  sendBtn.disabled = true;
  addMessage('user', parseMarkdown(query));
  addTyping(query);
  let coords = null;

  try {
    coords = await getUserLocation();
  } catch (err) {
    coords = null;
  }

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: query,
        lat: coords ? coords.lat : null,
        lng: coords ? coords.lng : null,
        history: chatHistory,
        weather: document.getElementById('weatherTemp')?.textContent || null
      })
    });
    const data = await response.json();
    removeTyping();
    
    if (data.error) {
      addMessage('bot', 'Something went wrong. Please try again.');
      return;
    }

    chatHistory.push({ role: 'user', text: query });
    chatHistory.push({ role: 'model', text: data.response });
    if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
    
    currentBuilding = data.matched_building;
    const actions = [];
    if (data.redirect && data.map_url) {
      // CHANGED: actions are now {label, type, ...params} -- plain data, not
      // closures -- so a restored message after a page reload can rebuild
      // working buttons via runAction() instead of losing its behavior.
      // "Get Directions" — carries the user's live coords so the map page
      // auto-draws the walking route the moment it loads (needs geolocation).
      if (coords) {
        actions.push({ label: 'Get Directions', type: 'directions', url: data.map_url });
      }
      // "View on Map" — just highlights the building, no route (works even
      // without location permission).
      actions.push({ label: 'View on Map', type: 'navigate', url: data.map_url });
    }

    // NEW: when the reply is a day plan built from a schedule the person TYPED
    // (instead of uploading a file), show the same "Plan My Day" button the
    // upload flow shows. data.plan_day is the day index (0=Mon..5=Sat) the
    // server planned, or null when there's nothing to route.
    if (data.plan_day !== undefined && data.plan_day !== null) {
      // notify:false -> no "class starting soon" reminders for typed
      // schedules. Those reminders use each class's start time with TODAY'S
      // date, and typed schedules often have assumed times or a different day.
      actions.push({ label: 'Plan My Day', type: 'planMyDay', day: data.plan_day, notify: false });
    }

    addMessage('bot', parseMarkdown(data.response), actions);
  } catch (error) {
    console.error('Chat error:', error);
    removeTyping();
    addMessage('bot', 'Could not reach the server.');
  } finally {
    sendBtn.disabled = false;
    chatInput.focus();
  }
}

// Single click handler for send button
sendBtn.addEventListener('click', async () => {
  const query = chatInput.value.trim();

  if (selectedFile) {
    // CHANGED: this whole branch used to leave the attached-file card stuck
    // on screen with no feedback while the upload/parse ran (which can take
    // a few seconds through Gemini -> Groq), and then either mis-relocated
    // it into the chat log via appendChild (a MOVE, not a copy) or permanently
    // deleted the #fileCard placeholder via .remove() -- breaking every
    // attachment after the first. Fixed below: the card is hidden the
    // MOMENT send is clicked (instant feedback instead of appearing frozen),
    // it's cleared with clearFileCard() (hide + reset, never destroyed), and
    // the existing typing indicator is reused so the wait matches normal chat.
    const fileToSend = selectedFile;
    clearFileCard();
    sendBtn.disabled = true;
    addTyping('', ['Reading your timetable', 'Matching venues to the map', 'Saving your schedule']);

    try {
      const formData = new FormData();

      if (fileToSend.type.includes('pdf')) {
        formData.append('pdf', fileToSend);
      } else {
        const text = await fileToSend.text();
        formData.append('text', text);
      }

      const response = await fetch('/api/timetable/upload', {
        method: 'POST',
        body: formData
      });

      const data = await response.json();
      removeTyping();

      if (data.success) {
        const msg = `Success: ${data.message}`;
        addMessage('bot', msg, [
          { label: 'Plan My Day', type: 'planMyDay', day: null, notify: true }
        ]);
      } else {
        addMessage('bot', `Error: ${data.error}`);
      }
    } catch (error) {
      console.error('Upload failed:', error);
      removeTyping();
      addMessage('bot', 'Upload failed. Try again.');
    } finally {
      sendBtn.disabled = false;
    }
  } else if (query) {
    // Handle regular chat
    sendQuery(query);
  }
});

// CHANGED: takes an optional `day` (0=Mon..5=Sat) so the chat button can plan the
// day the person actually typed, not just today, and an optional `notify` flag.
// Called with no arguments (the upload flow), it behaves exactly as before.
async function planMyDay(day = null, { notify = true } = {}) {
  if (typeof day !== 'number') day = null; // guards against an Event object sneaking in
  addTyping('', ['Reading your timetable', 'Mapping your route', 'Checking places near each class']);
  try {
    const response = await fetch(day === null ? '/api/routes/plan-day' : `/api/routes/plan-day?day=${day}`);
    const data = await response.json();
    removeTyping();

    if (data.message) {
      // CHANGED: chatHistory must update BEFORE addMessage() -- addMessage
      // now saves chat state (including chatHistory) on every call, so
      // calling it first would persist chatHistory one turn out of date.
      chatHistory.push({ role: 'model', text: data.message });
      if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
      addMessage('bot', data.message);
      return;
    }

    let summary = `Here's your day: ${data.stops.length} stop(s), ` +
      `${data.route.total_walk_minutes} min total walking (${data.route.total_distance_meters}m). ` +
      `Roughly ${data.total_steps.toLocaleString()} steps, ${data.total_calories} calories.`;

    if (data.skipped.length) {
      const names = data.skipped.map(s => s.course_code).join(', ');
      summary += ` Couldn't locate: ${names}.`;
    }

    if (data.breaks.length) {
      data.breaks.forEach(b => {
        summary += `\n\nYou've got a ${b.gap_minutes}-min break after ${b.after_course}.`;
        if (b.nearest_facility) {
          summary += ` ${b.nearest_facility.name} is nearby — tap View on Map to locate it.`;
        }
      });
    }

    if (notify) scheduleClassNotifications(data.stops);

    // pass stop building IDs to the map page -- computed up front now
    // (rather than inside a closure) so it's plain, serializable data.
    const ids = data.stops.map(s => s.building_id).join(',');
    const actions = [
      { label: 'View on Map', type: 'navigate', url: `/map?stops=${ids}` }
    ];

    // CHANGED: same ordering fix as above -- chatHistory before addMessage.
    chatHistory.push({ role: 'model', text: summary });
    if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
    addMessage('bot', summary, actions);
  } catch (error) {
    console.error('Plan my day error:', error);
    removeTyping();
    addMessage('bot', 'Could not build your day plan. Try again.');
  }
}

let scheduledNotificationTimers = [];

function scheduleClassNotifications(stops) {
  scheduledNotificationTimers.forEach(id => clearTimeout(id));
  scheduledNotificationTimers = [];

  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') {
    Notification.requestPermission();
    return;
  }

  const now = new Date();
  stops.forEach(stop => {
    if (!stop.start_time) return;
    const [h, m] = stop.start_time.split(':').map(Number);
    const classTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
    const notifyTime = new Date(classTime.getTime() - 5 * 60 * 1000);
    const msUntilNotify = notifyTime - now;

    if (msUntilNotify > 0) {
      const timerId = setTimeout(() => {
        new Notification('Class starting soon', {
          body: `${stop.course_code} at ${stop.venue || 'venue TBD'} starts in 5 minutes.`
        });
      }, msUntilNotify);
      scheduledNotificationTimers.push(timerId);
    }
  });
}

chatInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (selectedFile) {
      sendBtn.click();
    } else {
      sendQuery(chatInput.value);
    }
  }
});

function setQuery(q) {
  chatInput.value = q;
  chatInput.focus();
  sendQuery(q);
}

// File upload button
if (inputBtn) {
  inputBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.txt';
    input.onchange = (e) => {
      selectedFile = e.target.files[0];
      if (selectedFile) {
        displayUploadedFile();
      }
    };
    input.click();
  });
}

function displayUploadedFile() {
  const fileCard = document.getElementById('fileCard');
  fileCard.style.display = 'block';

  let fileType = 'File';
  if (selectedFile.type.includes('pdf')) fileType = 'PDF';
  else fileType = 'Text';
  // const input = document.getElementById('inputArea');
  // function positionFileCard(input, fileCard) {
  // // 1. Get the boundary coordinates of the input
  // const rect = input.getBoundingClientRect();

  // // 2. Account for page scrolling so the card doesn't misalign when scrolling
  // const scrollTop = window.scrollY || document.documentElement.scrollTop;
  // const scrollLeft = window.scrollX || document.documentElement.scrollLeft;

  // // 3. Apply coordinates (Example: Placing the card directly below the input)
  // uploaded-file-card.style.top = `${rect.top + scrollTop}px`;
  // uploaded-file-card.style.left = `${rect.left + scrollLeft}px`;
  // }

  fileCard.innerHTML = `
    <div class="file-icon">${fileType}</div>
    <div class="file-info">
      <div class="file-name">${selectedFile.name}</div>
      <div class="file-size">${(selectedFile.size / 1024).toFixed(1)} KB</div>
    </div>
    <button class="file-remove" onclick="removeUploadedFile(this)"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-x-icon lucide-x"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
  `;
  // CHANGED: #fileCard is a fixed placeholder that already lives directly
  // above the input box (see index.html) -- it used to get MOVED here via
  // chatMessages.appendChild(fileCard), which is what made it visually land
  // right above the input bar instead of staying attached to it. Just
  // leaving it where it already sits in the DOM is the actual fix.
}

// CHANGED: used to permanently delete the #fileCard node from the DOM via
// .remove(), which broke every attachment attempt after the first (the next
// displayUploadedFile() call would find #fileCard gone and throw). This now
// just hides it and clears its content, so the same node can be reused.
function clearFileCard() {
  selectedFile = null;
  const fileCard = document.getElementById('fileCard');
  if (fileCard) {
    fileCard.style.display = 'none';
    fileCard.innerHTML = '';
  }
}

function removeUploadedFile(btn) {
  clearFileCard();
}

//Dark Mode
const toggle = document.getElementById('themeToggle');

toggle.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme;

    if(current === 'dark'){
        document.documentElement.dataset.theme = 'light';
        localStorage.setItem('theme','light');
    }else{
        document.documentElement.dataset.theme = 'dark';
        localStorage.setItem('theme','dark');
    }
});

document.documentElement.dataset.theme =
    localStorage.getItem('theme') || 'light';
async function loadWeather() {
  try {
    // Makurdi coordinates
    const res = await fetch(
      'https://api.open-meteo.com/v1/forecast?latitude=7.7256&longitude=8.5477&current=temperature_2m,weathercode&timezone=Africa%2FLagos'
    );
    const data = await res.json();
    const temp = Math.round(data.current.temperature_2m);
    const code = data.current.weathercode;
    const desc = weatherDesc(code);
    const tempEl = document.getElementById('weatherTemp');
    const descEl = document.getElementById('weatherDesc');
    if (tempEl) tempEl.textContent = `${temp}°C`;
    if (descEl) descEl.textContent = desc;
  } catch (e) {
    const descEl = document.getElementById('weatherDesc');
    if (descEl) descEl.textContent = 'Unavailable';
  }
}

function weatherDesc(code) {
  if (code === 0) return 'Clear sky';
  if (code <= 3) return 'Partly cloudy';
  if (code <= 49) return 'Foggy';
  if (code <= 69) return 'Rainy';
  if (code <= 79) return 'Snowy';
  if (code <= 99) return 'Thunderstorm';
  return 'Unknown';
}


loadWeather();