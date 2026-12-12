/* AI 비서실 웹 클라이언트
 *
 * - Google 로그인 게이트 (세션 토큰은 sessionStorage 에만 보관)
 * - 탭 2개: 비서실 지시(25초 폴링) / 에이전트 채팅방(28초 피드 동기화)
 * - 3인 말풍선: 사용자=오른쪽 노랑, 구름이(피클)=왼쪽 민트, 방글이(뮤즈)=왼쪽 연보라
 * - 2턴 이후 중계문은 가운데 한 줄 배지(접이식)
 *
 * 프론트엔드에는 비밀값이 없습니다. config.js 의 공개 값(클라이언트 ID·relay 주소)만 씁니다.
 */
(function () {
  'use strict';

  var CFG = Object.assign({ GOOGLE_CLIENT_ID: '', RELAY_URL: '' }, window.AI_OFFICE_CONFIG || {});
  var STORE_KEYS = {
    session: 'ai_office_session',
    mode: 'ai_office_mode',
    turns: 'ai_office_turns',
    tab: 'ai_office_tab'
  };
  var POLL_MS = { inbox: 25000, room: 28000 };
  var MAX_FEED = 100;

  var state = {
    session: null,
    tab: 'inbox',
    mode: 'single',
    turns: 4,
    target: 'muse',
    items: [],
    clearedAt: 0,
    stickToBottom: true,
    autoScroll: false,
    expanded: {},
    acked: {},
    syncing: false,
    sending: false,
    lastSyncAt: 0,
    statusText: '',
    statusAt: 0,
    statusKind: 'default',
    statusIsError: false
  };

  // ---------------------------------------------------------------- helpers
  function $(selector) { return document.querySelector(selector); }
  function $$(selector) { return Array.prototype.slice.call(document.querySelectorAll(selector)); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function relayUrl() {
    return String(CFG.RELAY_URL || '').replace(/\/+$/, '');
  }

  function fmtTime(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    try {
      return date.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Seoul' });
    } catch (err) {
      return date.toTimeString().slice(0, 5);
    }
  }

  function createdMs(item) {
    var time = new Date(item.created_at || 0).getTime();
    return isNaN(time) ? 0 : time;
  }

  function stripHeader(text) {
    return String(text || '')
      .replace(/^\[자동\s*회의\s*\d+\s*\/\s*\d+\]\s*/, '')
      .replace(/^\[자동\s*회의\s*\d+\s*\/\s*\d+\]\s*/gm, '')
      .split('\n')[0]
      .trim();
  }

  function speakerOf(item) {
    return item.source === 'pickle' ? 'pickle' : 'muse';
  }

  function speakerName(source) {
    return source === 'pickle' ? '구름이' : '방글이';
  }

  function speakerRole(source) {
    return source === 'pickle' ? '피클' : '뮤즈';
  }

  function isRelay(item) {
    return !!item.meeting_id && Number(item.turn_index || 1) > 1;
  }

  // 지시 탭에서만 대상을 고른다. 채팅방의 1회 질문은 뮤즈에게 간다.
  function effectiveTarget() {
    return state.mode === 'single' && state.tab === 'inbox' ? state.target : 'muse';
  }

  function activeMeeting() {
    var found = null;
    state.items.forEach(function (item) {
      if (item.meeting_id && item.status === 'pending') found = item;
    });
    return found;
  }

  // 가장 최근 회의의 마지막 항목(진행 중이든 끝났든) — 입력창 배지 계산용
  function lastMeetingItem() {
    var found = null;
    state.items.forEach(function (item) {
      if (item.meeting_id) found = item;
    });
    return found;
  }

  // ------------------------------------------------------------- 세션 보관
  function readSession() {
    try {
      var raw = sessionStorage.getItem(STORE_KEYS.session);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || !saved.token) return null;
      if (saved.expiresAt && saved.expiresAt * 1000 <= Date.now()) {
        sessionStorage.removeItem(STORE_KEYS.session);
        return null;
      }
      return saved;
    } catch (err) {
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    try { sessionStorage.setItem(STORE_KEYS.session, JSON.stringify(session)); } catch (err) { /* 저장 실패는 무시 */ }
  }

  function clearSession() {
    state.session = null;
    try { sessionStorage.removeItem(STORE_KEYS.session); } catch (err) { /* noop */ }
  }

  function readChoice(key, allowed, fallback) {
    var value = sessionStorage.getItem(key);
    return allowed.indexOf(value) >= 0 ? value : fallback;
  }

  // ------------------------------------------------------------------ HTTP
  function api(path, options) {
    options = options || {};
    var headers = { Accept: 'application/json' };
    if (options.auth !== 'none' && state.session) {
      headers.Authorization = 'Bearer ' + state.session.token;
    }
    var init = { method: options.method || 'GET', headers: headers };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    return fetch(relayUrl() + path, init).then(function (response) {
      return response.text().then(function (raw) {
        var data = {};
        if (raw) {
          try { data = JSON.parse(raw); } catch (err) { data = { detail: raw.slice(0, 200) }; }
        }
        if (response.status === 401 && options.auth !== 'none') {
          handleUnauthorized(data.detail);
          var authError = new Error(data.detail || '로그인이 필요합니다.');
          authError.status = 401;
          throw authError;
        }
        if (!response.ok) {
          var error = new Error(data.detail || ('HTTP ' + response.status));
          error.status = response.status;
          throw error;
        }
        return data;
      });
    });
  }

  function handleUnauthorized(message) {
    clearSession();
    setLoginError(message || '세션이 만료되었습니다. 다시 로그인해 주세요.');
    showLogin();
  }

  // --------------------------------------------------------------- 화면 전환
  function showLogin(options) {
    options = options || {};
    $('#appScreen').hidden = true;
    $('#loginScreen').hidden = false;
    if (options.message) setLoginError(options.message);
  }

  function showApp() {
    $('#loginScreen').hidden = true;
    $('#appScreen').hidden = false;
    $('#loginError').hidden = true;
    $('#userEmail').textContent = (state.session && state.session.email) || '';
    updateComposer();
    render();
    syncFeed();
  }

  function setLoginError(message) {
    var node = $('#loginError');
    if (!message) { node.hidden = true; node.textContent = ''; return; }
    node.hidden = false;
    node.textContent = message;
  }

  function setStatus(text, isError, kind) {
    state.statusText = text || '';
    state.statusAt = Date.now();
    state.statusIsError = !!isError;
    state.statusKind = kind || 'manual';
    var node = $('#statusText');
    node.textContent = state.statusText || '대기 중';
    node.classList.toggle('is-error', !!isError);
  }

  // 데이터가 갱신되면 기본 상태줄은 항상 다시 계산한다.
  function refreshDefaultStatus() {
    if (state.statusKind === 'default' || Date.now() - state.statusAt > 6000) {
      setStatus(defaultStatus(), false, 'default');
    }
  }

  function defaultStatus() {
    var meeting = activeMeeting();
    if (meeting) {
      return '다음 답변을 기다려요 · ' + speakerName(speakerOf(meeting));
    }
    if (state.lastSyncAt) return '최근 확인 ' + fmtTime(new Date(state.lastSyncAt).toISOString());
    return '대기 중';
  }

  function switchTab(tab) {
    if (tab !== 'inbox' && tab !== 'room') return;
    state.tab = tab;
    try { sessionStorage.setItem(STORE_KEYS.tab, tab); } catch (err) { /* noop */ }

    var inboxActive = tab === 'inbox';
    $('#tabBtnInbox').classList.toggle('is-active', inboxActive);
    $('#tabBtnRoom').classList.toggle('is-active', !inboxActive);
    $('#tabBtnInbox').setAttribute('aria-selected', String(inboxActive));
    $('#tabBtnRoom').setAttribute('aria-selected', String(!inboxActive));
    $('#tabInbox').hidden = !inboxActive;
    $('#tabRoom').hidden = inboxActive;

    state.stickToBottom = true;
    updateComposer();
    render();
    syncFeed();
  }

  // --------------------------------------------------------------- 렌더링
  function visibleItems() {
    return state.items.filter(function (item) {
      return createdMs(item) > state.clearedAt;
    });
  }

  function render() {
    if (!state.session) return;
    renderInbox();
    renderRoom();
    updateComposer();
    scheduleAck();
  }

  function renderInbox() {
    var list = $('#inboxList');
    var items = visibleItems()
      .filter(function (item) { return !item.meeting_id; })
      .slice(-30)
      .reverse();

    list.textContent = '';
    $('#inboxEmpty').hidden = items.length > 0;

    items.forEach(function (item) {
      var card = el('article', 'inbox-card');

      var head = el('div', 'inbox-head');
      var chip = el('span', 'inbox-target ' + (speakerOf(item) === 'pickle' ? 'is-pickle' : 'is-muse'),
        '→ ' + speakerName(speakerOf(item)) + ' · ' + speakerRole(speakerOf(item)));
      head.appendChild(chip);
      head.appendChild(el('time', null, fmtTime(item.created_at)));
      head.appendChild(el('span', 'state-chip ' + (item.status === 'done' ? 'done' : 'pending'),
        item.status === 'done' ? '답변 도착' : '대기'));
      card.appendChild(head);

      card.appendChild(el('p', 'inbox-q', stripHeader(item.message)));

      if (item.status === 'done' && item.reply) {
        var answer = el('div', 'inbox-a ' + (speakerOf(item) === 'pickle' ? 'is-pickle' : ''));
        answer.textContent = item.reply;
        card.appendChild(answer);
      } else {
        card.appendChild(el('p', 'inbox-wait', '아직 답변 전이에요. 25초마다 확인하고 있어요.'));
      }

      list.appendChild(card);
    });
  }

  function renderRoom() {
    var list = $('#roomList');
    var items = visibleItems();

    list.textContent = '';
    $('#roomEmpty').hidden = items.length > 0;
    $('#clearBtn').disabled = items.length === 0;
    $('#undoBtn').hidden = state.clearedAt === 0;

    items.forEach(function (item) {
      if (isRelay(item)) list.appendChild(relayRow(item));
      else list.appendChild(userRow(item));

      if (item.status === 'done' && item.reply) list.appendChild(replyRow(item));
      else if (item.status === 'pending') list.appendChild(typingRow(item));
    });

    var meeting = activeMeeting();
    var badge = $('#meetingBadge');
    if (meeting) {
      badge.hidden = false;
      badge.textContent = '회의 ' + meeting.turn_index + '/' + meeting.max_turns + ' 진행 중';
      $('#roomHint').textContent = '28초마다 자동으로 맞춰요';
    } else {
      badge.hidden = true;
      $('#roomHint').textContent = items.length ? '28초마다 자동으로 맞춰요' : '주제를 던지면 둘이 회의를 시작해요';
    }

    if (state.stickToBottom) scrollToBottom(list);
  }

  function scrollBox(list) {
    return list.closest('.panels') || list.parentElement || list;
  }

  function scrollToBottom(list) {
    var box = scrollBox(list);
    state.autoScroll = true;
    box.scrollTop = box.scrollHeight;
    window.setTimeout(function () { state.autoScroll = false; }, 120);
  }

  // 사용자가 위로 올려 읽는 중이면 새 메시지가 와도 바닥으로 끌어내리지 않는다.
  function bindScrollStick() {
    var box = $('.panels');
    if (!box) return;
    box.addEventListener('scroll', function () {
      if (state.autoScroll) return;
      state.stickToBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    }, { passive: true });
  }

  function avatar(kind) {
    var node = el('div', 'avatar ' + kind, kind === 'muse' ? '방' : kind === 'pickle' ? '구' : '나');
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function userRow(item) {
    var row = el('div', 'msg is-right');
    row.setAttribute('data-item-id', item.id);
    row.setAttribute('data-kind', 'user');
    row.appendChild(avatar('user'));

    var wrap = el('div', 'bubble-wrap');
    var bubble = el('div', 'bubble user');
    if (item.meeting_id) {
      bubble.appendChild(el('span', 'meeting-tag', '🤝 자동 회의 · ' + item.max_turns + '턴'));
      bubble.appendChild(document.createElement('br'));
    }
    bubble.appendChild(document.createTextNode(item.meeting_id ? (item.topic || stripHeader(item.message)) : item.message));
    wrap.appendChild(bubble);
    wrap.appendChild(el('div', 'msg-meta', fmtTime(item.created_at)));
    row.appendChild(wrap);
    return row;
  }

  function replyRow(item) {
    var who = speakerOf(item);
    var row = el('div', 'msg');
    row.setAttribute('data-item-id', item.id);
    row.setAttribute('data-kind', who);
    row.appendChild(avatar(who));

    var wrap = el('div', 'bubble-wrap');
    var speaker = el('div', 'speaker');
    speaker.appendChild(document.createTextNode(speakerName(who)));
    speaker.appendChild(el('em', null, ' · ' + speakerRole(who)));
    wrap.appendChild(speaker);

    var bubble = el('div', 'bubble ' + who);
    bubble.appendChild(document.createTextNode(item.reply));
    wrap.appendChild(bubble);
    wrap.appendChild(el('div', 'msg-meta', fmtTime(item.replied_at || item.created_at)));
    row.appendChild(wrap);
    return row;
  }

  function typingRow(item) {
    var who = speakerOf(item);
    var row = el('div', 'msg');
    row.setAttribute('data-kind', who + '-typing');
    row.appendChild(avatar(who));

    var wrap = el('div', 'bubble-wrap');
    var speaker = el('div', 'speaker');
    speaker.appendChild(document.createTextNode(speakerName(who)));
    speaker.appendChild(el('em', null, ' · ' + speakerRole(who)));
    wrap.appendChild(speaker);

    var typing = el('div', 'typing');
    typing.appendChild(document.createTextNode(who === 'pickle' ? '검토 중' : '작성 중'));
    typing.appendChild(el('i'));
    typing.appendChild(el('i'));
    typing.appendChild(el('i'));
    wrap.appendChild(typing);

    if (item.meeting_id) {
      wrap.appendChild(el('div', 'msg-meta', '회의 ' + item.turn_index + '/' + item.max_turns + ' 턴'));
    }
    row.appendChild(wrap);
    return row;
  }

  function relayRow(item) {
    var wrap = el('div', 'relay');
    wrap.setAttribute('data-item-id', item.id);
    wrap.setAttribute('data-kind', 'relay');

    var done = item.status === 'done';
    var target = speakerRole(item.source === 'pickle' ? 'pickle' : 'muse');
    var label = '🤝 회의 ' + item.turn_index + '/' + item.max_turns + ' · ' +
      (done ? target + ' 답변 도착' : target + '에게 전달 중');

    var expanded = !!state.expanded[item.id];
    var badge = el('button', 'relay-badge' + (done ? ' is-done' : ''), label);
    badge.type = 'button';
    badge.setAttribute('aria-expanded', String(expanded));

    var detail = el('div', 'relay-detail', item.message);
    detail.hidden = !expanded;

    badge.addEventListener('click', function () {
      var next = !state.expanded[item.id];
      state.expanded[item.id] = next;
      badge.setAttribute('aria-expanded', String(next));
      detail.hidden = !next;
    });

    wrap.appendChild(badge);
    wrap.appendChild(detail);
    return wrap;
  }

  // ------------------------------------------------------------- 화면 확인(ack)
  var ackTimer = null;
  function scheduleAck() {
    if (ackTimer) return;
    ackTimer = window.setTimeout(function () {
      ackTimer = null;
      ackVisible();
    }, 350);
  }

  function ackVisible() {
    if (!state.session || !state.tab) return;
    var ids = [];
    var items = state.tab === 'inbox'
      ? visibleItems().filter(function (item) { return !item.meeting_id; })
      : visibleItems();
    items.forEach(function (item) {
      if (item.status === 'done' && !item.acked && !state.acked[item.id]) ids.push(item.id);
    });
    if (!ids.length) return;
    ids.slice(0, 50).forEach(function (id) { state.acked[id] = true; });

    api('/api/muse-chat/ack', { method: 'POST', body: { ids: ids.slice(0, 50) } })
      .then(function () {
        state.items.forEach(function (item) {
          if (ids.indexOf(item.id) >= 0) item.acked = true;
        });
      })
      .catch(function () {
        ids.forEach(function (id) { delete state.acked[id]; });
      });
  }

  // ------------------------------------------------------------------ 동기화
  function syncFeed() {
    if (!state.session || state.syncing) return Promise.resolve();
    if (!relayUrl()) {
      setStatus('config.js 에 RELAY_URL 이 없습니다.', true);
      return Promise.resolve();
    }
    state.syncing = true;
    return api('/api/agent-chat/feed?limit=' + MAX_FEED)
      .then(function (data) {
        state.items = (data.items || []).slice(-MAX_FEED);
        state.lastSyncAt = Date.now();
        render();
        refreshDefaultStatus();
      })
      .catch(function (error) {
        if (error.status === 401) return;
        setStatus('동기화 실패: ' + error.message, true);
      })
      .then(function () {
        state.syncing = false;
      });
  }

  // ------------------------------------------------------------------ 보내기
  function send() {
    var input = $('#messageInput');
    var text = input.value.trim();
    if (!text || state.sending) return;
    if (!relayUrl()) {
      setStatus('config.js 에 RELAY_URL 이 없습니다.', true);
      return;
    }

    var meeting = state.mode === 'meeting';
    var body = { message: text, meeting_turns: meeting ? state.turns : 1 };
    if (!meeting) body.target = effectiveTarget();

    state.sending = true;
    $('#sendBtn').disabled = true;
    setStatus(meeting ? '회의를 여는 중…' : '보내는 중…', false);

    api('/api/muse-chat/send', { method: 'POST', body: body })
      .then(function () {
        input.value = '';
        autoGrow();
        if (meeting) {
          setStatus('회의 ' + state.turns + '턴을 시작했어요 · 다음 답변을 기다려요', false, 'manual');
          switchTab('room');
        } else {
          setStatus('보냈어요 · ' + speakerName(effectiveTarget()) + ' 답변을 기다려요', false, 'manual');
          if (state.tab !== 'inbox') switchTab('inbox');
        }
        return syncFeed();
      })
      .catch(function (error) {
        if (error.status !== 401) setStatus('보내기 실패: ' + error.message, true);
      })
      .then(function () {
        state.sending = false;
        $('#sendBtn').disabled = false;
      });
  }

  // ------------------------------------------------------------------ 입력창
  function setMode(mode) {
    if (mode !== 'single' && mode !== 'meeting') return;
    state.mode = mode;
    try { sessionStorage.setItem(STORE_KEYS.mode, mode); } catch (err) { /* noop */ }
    updateComposer();
  }

  function setTurns(turns) {
    state.turns = [4, 6, 8].indexOf(turns) >= 0 ? turns : 4;
    try { sessionStorage.setItem(STORE_KEYS.turns, String(state.turns)); } catch (err) { /* noop */ }
    updateComposer();
  }

  function setTarget(target) {
    state.target = target === 'pickle' ? 'pickle' : 'muse';
    updateComposer();
  }

  function updateComposer() {
    var meeting = state.mode === 'meeting';

    $$('#modeToggle .seg').forEach(function (button) {
      var active = button.getAttribute('data-mode') === state.mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });

    $('#turnPills').hidden = !meeting;
    $$('#turnPills .pill').forEach(function (button) {
      var active = Number(button.getAttribute('data-turns')) === state.turns;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });

    var showTarget = !meeting && state.tab === 'inbox';
    $('#targetRow').hidden = !showTarget;
    $$('input[name="target"]').forEach(function (radio) {
      radio.checked = radio.value === state.target;
    });

    var input = $('#messageInput');
    if (meeting) {
      input.placeholder = '회의 주제를 입력하세요 (예: 12월 콘텐츠 3편 기획)';
    } else {
      input.placeholder = speakerName(effectiveTarget()) + '에게 물어볼 내용을 입력하세요';
    }

    var turnBadge = $('#turnBadge');
    var badgeMeeting = lastMeetingItem();
    // 최근 회의가 지금 고른 턴 수와 같을 때만 그 진행 상황을 보여 준다.
    var sameMeeting = badgeMeeting && Number(badgeMeeting.max_turns) === state.turns;
    var currentTurn = sameMeeting ? Number(badgeMeeting.turn_index || 1) : 1;
    if (meeting) {
      turnBadge.hidden = false;
      turnBadge.textContent = '회의 ' + currentTurn + '/' + state.turns;
    } else {
      turnBadge.hidden = true;
    }

    refreshDefaultStatus();
  }

  function autoGrow() {
    var input = $('#messageInput');
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }

  // ------------------------------------------------------------ Google 로그인
  function initGoogle() {
    var clientId = String(CFG.GOOGLE_CLIENT_ID || '').trim();
    if (!clientId || clientId.indexOf('YOUR_') === 0) {
      $('#googleButton').hidden = true;
      $('#loginRetryBtn').hidden = true;
      setLoginError('config.js 에 GOOGLE_CLIENT_ID 를 넣어 주세요. (Google Cloud OAuth 웹 클라이언트 ID)');
      return;
    }
    var script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = function () {
      if (!window.google || !window.google.accounts || !window.google.accounts.id) {
        setLoginError('Google 로그인 스크립트를 불러오지 못했습니다. 새로고침해 주세요.');
        return;
      }
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: onGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true
      });
      window.google.accounts.id.renderButton($('#googleButton'), {
        type: 'standard',
        theme: 'filled_black',
        size: 'large',
        shape: 'pill',
        text: 'signin_with',
        locale: 'ko'
      });
      $('#loginRetryBtn').hidden = true;
    };
    script.onerror = function () {
      $('#googleButton').hidden = true;
      $('#loginRetryBtn').hidden = false;
      setLoginError('Google 로그인 스크립트를 불러오지 못했습니다. 네트워크를 확인하고 다시 시도해 주세요.');
    };
    document.head.appendChild(script);
  }

  function onGoogleCredential(response) {
    setLoginError('');
    var credential = response && response.credential;
    if (!credential) {
      setLoginError('Google 로그인 응답이 비어 있습니다. 다시 시도해 주세요.');
      return;
    }
    api('/api/auth/google', { method: 'POST', body: { credential: credential }, auth: 'none' })
      .then(function (data) {
        saveSession({
          token: data.access_token,
          email: data.email,
          name: data.name || '',
          expiresAt: data.expires_at || (Math.floor(Date.now() / 1000) + 86400)
        });
        showApp();
      })
      .catch(function (error) {
        setLoginError(error.status === 403
          ? '허용되지 않은 계정입니다. ALLOWED_EMAILS 에 등록된 Google 계정으로 로그인해 주세요.'
          : '로그인하지 못했습니다: ' + error.message);
      });
  }

  function logout() {
    clearSession();
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try { window.google.accounts.id.disableAutoSelect(); } catch (err) { /* noop */ }
    }
    state.items = [];
    state.clearedAt = 0;
    state.lastSyncAt = 0;
    setStatus('대기 중', false, 'default');
    showLogin({ message: '로그아웃되었습니다.' });
  }

  // ------------------------------------------------------------------ 정리/되돌리기 (화면에서만)
  function clearView() {
    state.clearedAt = Date.now();
    render();
    setStatus('화면만 정리했어요. 서버 기록은 그대로예요.', false, 'manual');
  }

  function undoClear() {
    state.clearedAt = 0;
    render();
    setStatus('정리한 화면을 되돌렸어요.', false, 'manual');
  }

  // ------------------------------------------------------------------ 이벤트
  function bindEvents() {
    $('#logoutBtn').addEventListener('click', logout);
    $('#loginRetryBtn').addEventListener('click', function () { window.location.reload(); });

    $('#tabBtnInbox').addEventListener('click', function () { switchTab('inbox'); });
    $('#tabBtnRoom').addEventListener('click', function () { switchTab('room'); });

    $$('#modeToggle .seg').forEach(function (button) {
      button.addEventListener('click', function () { setMode(button.getAttribute('data-mode')); });
    });
    $$('#turnPills .pill').forEach(function (button) {
      button.addEventListener('click', function () { setTurns(Number(button.getAttribute('data-turns'))); });
    });
    $$('input[name="target"]').forEach(function (radio) {
      radio.addEventListener('change', function () { if (radio.checked) setTarget(radio.value); });
    });

    $('#composer').addEventListener('submit', function (event) {
      event.preventDefault();
      send();
    });
    $('#messageInput').addEventListener('input', autoGrow);
    $('#messageInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send();
      }
    });

    $('#clearBtn').addEventListener('click', clearView);
    $('#undoBtn').addEventListener('click', undoClear);

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.session) syncFeed();
    });

    // 탭별 폴링 주기: 지시 25초 / 채팅방 28초
    window.setInterval(function () {
      if (!state.session || document.hidden) return;
      var period = POLL_MS[state.tab] || POLL_MS.inbox;
      if (Date.now() - state.lastSyncAt >= period) syncFeed();
    }, 1000);
  }

  // ------------------------------------------------------------------ 시작
  function boot() {
    state.mode = readChoice(STORE_KEYS.mode, ['single', 'meeting'], 'single') === 'meeting' ? 'meeting' : 'single';
    var savedTurns = Number(sessionStorage.getItem(STORE_KEYS.turns));
    state.turns = [4, 6, 8].indexOf(savedTurns) >= 0 ? savedTurns : 4;
    state.tab = readChoice(STORE_KEYS.tab, ['inbox', 'room'], 'inbox');

    bindEvents();
    bindScrollStick();
    initGoogle();
    updateComposer();

    var session = readSession();
    if (session) {
      state.session = session;
      showApp();
      // 탭 버튼 상태를 저장된 탭에 맞춘다(피드 동기화는 showApp 이 한 번 수행)
      var inboxActive = state.tab === 'inbox';
      $('#tabBtnInbox').classList.toggle('is-active', inboxActive);
      $('#tabBtnRoom').classList.toggle('is-active', !inboxActive);
      $('#tabInbox').hidden = !inboxActive;
      $('#tabRoom').hidden = inboxActive;
      render();
    } else {
      showLogin();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
