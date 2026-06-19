/* Campus Navigator Home — chat logic */

const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const chatMessages = document.getElementById('chatMessages');
const inputBtn = document.getElementById('input-btn');

let currentBuilding = null;
let selectedFile = null;
let chatHistory = [];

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
function addMessage(role, html, actions = []) {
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
    actions.forEach(({ label, onClick }) => {
      const btn = document.createElement('button');
      btn.className = 'msg-action-btn';
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      act.appendChild(btn);
    });
    bubble.appendChild(act);
  }

  wrap.appendChild(bubble);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return wrap;
}

function addTyping() {
  const wrap = document.createElement('div');
  wrap.className = 'msg bot';
  wrap.id = 'typingIndicator';
  const dots = document.createElement('div');
  dots.className = 'typing-dots';
  dots.innerHTML = '<span></span><span></span><span></span>';
  wrap.appendChild(dots);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return wrap;
}

function removeTyping() {
  const t = document.getElementById('typingIndicator');
  if (t) t.remove();
}

function parseMarkdown(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>');
}

// Send regular query
async function sendQuery(query) {
  if (!query.trim()) return;
  chatInput.value = '';
  sendBtn.disabled = true;
  addMessage('user', parseMarkdown(query));
  addTyping();

  try {
    const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          query, 
          history: chatHistory,
          weather: `${weatherTemp}, ${weatherDesc}`
        }),
    });
    const data = await res.json();
    removeTyping();
    chatHistory.push({ role: 'user', text: query });
    chatHistory.push({ role: 'model', text: data.response });
    if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);

    if (data.error) {
      addMessage('bot', 'Something went wrong. Please try again.');
      return;
    }

    currentBuilding = data.building;
    const actions = [];
    if (data.redirect && data.map_url) {
      actions.push({
        label: 'View on Map',
        onClick: () => window.location.href = data.map_url
      });
    }
    if (data.building) {
      actions.push({
        label: 'Get Directions',
        onClick: () => {
          navigator.geolocation.getCurrentPosition(
            (position) => {
              const lat = position.coords.latitude;
              const lng = position.coords.longitude;
              window.location.href =
                `/map?highlight=${data.building.id}&fromlat=${lat}&fromlng=${lng}`;
            },
            (error) => {
              alert('Please allow location access to get directions.');
            }
          );
        }
      });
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
    // Handle file upload
    sendBtn.disabled = true;
    sendBtn.textContent = 'Uploading...';

    try {
      const formData = new FormData();

      if (selectedFile.type.includes('pdf')) {
        formData.append('pdf', selectedFile);
      } else if (selectedFile.type.includes('image')) {
        formData.append('image', selectedFile);
      } else {
        const text = await selectedFile.text();
        formData.append('text', text);
      }

      const response = await fetch('/api/timetable/upload', {
        method: 'POST',
        body: formData
      });

      const data = await response.json();
      selectedFile = null;
      document.querySelector('.uploaded-file-card')?.remove();

      if (data.success) {
        const msg = `Success: ${data.message}`;
        addMessage('bot', msg);
      } else {
        addMessage('bot', `Error: ${data.error}`);
      }
    } catch (error) {
      console.error('Upload failed:', error);
      addMessage('bot', 'Upload failed. Try again.');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send';
    }
  } else if (query) {
    // Handle regular chat
    sendQuery(query);
  }
});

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
    input.accept = 'image/*,.pdf,.txt';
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
  const fileCard = document.createElement('div');
  fileCard.className = 'uploaded-file-card';

  let fileType = 'File';
  if (selectedFile.type.includes('pdf')) fileType = 'PDF';
  else if (selectedFile.type.includes('image')) fileType = 'Image';
  else fileType = 'Text';

  fileCard.innerHTML = `
    <div class="file-icon">${fileType}</div>
    <div class="file-info">
      <div class="file-name">${selectedFile.name}</div>
      <div class="file-size">${(selectedFile.size / 1024).toFixed(1)} KB</div>
    </div>
    <button class="file-remove" onclick="removeUploadedFile(this)">x</button>
  `;

  chatMessages.appendChild(fileCard);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function removeUploadedFile(btn) {
  selectedFile = null;
  btn.closest('.uploaded-file-card').remove();
}

// Nav search
const navSearchInput = document.getElementById('navSearchInput');
if (navSearchInput) {
  navSearchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && navSearchInput.value.trim()) {
      setQuery(navSearchInput.value.trim());
      navSearchInput.value = '';
      chatInput.scrollIntoView({ behavior: 'smooth' });
    }
  });
}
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