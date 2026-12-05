(() => {
  const $ = (id) => document.getElementById(id);
  const STORAGE_KEY = 'smartParking_v2_state';
  const OLD_KEYS = ['smartParkingState','parkingData','smart_parking_data','smartParking','parkingDemoData'];
  if (!localStorage.getItem('smartParking_v2_migrated')) {
    OLD_KEYS.forEach(k => localStorage.removeItem(k));
    localStorage.setItem('smartParking_v2_migrated', '1');
  }
  const freshState = () => ({cards: [], sessions: [], capacity: 4});
  let state;
  try { state = JSON.parse(localStorage.getItem(STORAGE_KEY)) || freshState(); } catch { state = freshState(); }
  if (!Array.isArray(state.cards) || !Array.isArray(state.sessions)) state = freshState();
  state.capacity = Math.min(4, Math.max(1, Number(state.capacity) || 4));
  const legacyCards = state.cards;
  delete state.barriers;
  let movementChart = null, typeChart = null, modalAction = null;
  let parkingSlotData = null;
  let activePage = 'home';
  let frameId = null;
  let historyChanged = true;
  let recentChanged = true;
  let serverOffset = 0;
  let connected = false;
  let firebaseReady = false;
  let authGeneration = 0;
  const subscriptions = [];
  const barrierState = { in: null, out: null };
  const pendingCommands = { in: null, out: null };
  const serverNow = () => Date.now() + serverOffset;

  const fmt = (date) => date ? new Date(date).toLocaleString('vi-VN', {day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '';
  const dateKey = (date) => { const d = new Date(date); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
  const esc = (v='') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function listen(ref, handler, onError) {
    const callback = ref.on('value', handler, onError);
    subscriptions.push(() => ref.off('value', callback));
  }

  function scheduleRender() {
    if (frameId !== null) return;
    frameId = requestAnimationFrame(() => {
      frameId = null;
      if (!firebaseReady) return;
      if (activePage === 'home') renderHome();
      if (activePage === 'cards') renderCards();
      if (activePage === 'history') renderHistory();
      if (activePage === 'dashboard') renderDashboard();
    });
  }

  async function saveChanges(updates) {
    try {
      await firebase.database().ref().update(updates);
      return true;
    } catch (error) {
      console.error('Firebase đồng bộ thất bại:', error);
      showToast('Không thể lưu thay đổi lên Firebase.');
      return false;
    }
  }

  const typeName = (type) => type === 'resident' ? 'Cư dân' : 'Khách';
  const currentSessions = () => state.sessions.filter(s => !s.exitAt);
  const normalizeUID = uid => String(uid || '').trim().toUpperCase();
  const normalizePlate = plate => String(plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  let approvedMovements = {};

  function occupiedVehicles(parking) {
    const sessions = parking?.sessions || {};
    return [
      ...Object.values(sessions).filter(session => session && !session.exitAt),
      ...Object.values(parking?.pendingMovements || {})
        .filter(move => move?.side === 'in' && move.session && !sessions[move.sessionId])
        .map(move => move.session)
    ];
  }

  const insideCount = () => occupiedVehicles({
    sessions: Object.fromEntries(state.sessions.map(session => [session.id, session])),
    pendingMovements: approvedMovements
  }).length;
  const movementPath = 'parking/pendingMovements';
  const restoringMovements = new Set();

  async function restoreMovement(ref, id, movement) {
    if (!movement?.sessionId || !['in', 'out'].includes(movement.side) ||
        !Number.isFinite(movement.confirmedAt) || restoringMovements.has(id)) return;
    restoringMovements.add(id);
    try {
      const at = new Date(movement.recordedAt || movement.confirmedAt).toISOString();
      const sessionRef = firebase.database().ref(`parking/sessions/${movement.sessionId}`);
      const existing = await sessionRef.once('value');
      if (movement.side === 'out' && !existing.exists()) return;
      const result = await sessionRef.transaction(current => {
        if (movement.side === 'in') return current || { ...movement.session, entryAt: at };
        if (current) return current.exitAt ? current : { ...current, exitAt: at };
      }, undefined, false);
      if (!result.committed) return;
      await ref.child(id).remove();
    } catch (error) {
      console.error('Chưa thể khôi phục lượt xe:', error);
    } finally {
      restoringMovements.delete(id);
    }
  }

  const freeCount = () => Math.max(0, state.capacity - insideCount());

  const showToast = (message) => {
    let container = document.getElementById('toastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toastContainer';
      Object.assign(container.style, {
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        zIndex: '9999',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        maxWidth: '340px',
        pointerEvents: 'none'
      });
      document.body.appendChild(container);
    }

    const t = document.createElement('div');
    t.className = 'toast';
    Object.assign(t.style, {
      position: 'static',
      margin: '0',
      padding: '12px 16px',
      borderRadius: '10px',
      background: '#1e293b',
      color: '#ffffff',
      fontSize: '14px',
      boxShadow: '0 6px 18px rgba(0,0,0,0.2)',
      opacity: '1',
      transition: 'opacity 0.3s ease'
    });
    t.textContent = message;
    container.appendChild(t);

    if (container.children.length > 4) {
      container.firstElementChild.remove();
    }

    setTimeout(() => {
      t.style.opacity = '0';
      setTimeout(() => t.remove(), 300);
    }, 4000);
  };

  const showModal = (html, onReady) => { $('modalContent').innerHTML=html; $('modalBackdrop').classList.remove('hidden'); if(onReady) onReady(); };
  const closeModal = () => { $('modalBackdrop').classList.add('hidden'); $('modalContent').innerHTML=''; modalAction=null; };
  const switchPage = (page) => {
    activePage = page;
    document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id===`page-${page}`));
    document.querySelectorAll('.nav-item').forEach(b=>b.classList.toggle('active',b.dataset.page===page));
    $('pageTitle').textContent = ({home:'Trang chủ',dashboard:'Dashboard thống kê',cards:'Quản lí thẻ',history:'Lịch sử gửi xe'})[page] || 'Trang chủ';
    $('sidebar').classList.remove('open');
    scheduleRender();
  };
  const login = () => { $('loginScreen').classList.add('hidden'); $('appShell').classList.remove('hidden'); $('todayLabel').textContent=new Date().toLocaleDateString('vi-VN',{weekday:'short',day:'2-digit',month:'2-digit',year:'numeric'}); $('capacityInput').value = state.capacity; renderBarriers(); scheduleRender(); };
  
  $('loginForm').addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('username').value.trim();
    const password = $('password').value;
    const errorEl = $('loginError');
    errorEl.textContent = '';

    try {
      await firebase.auth().setPersistence(firebase.auth.Auth.Persistence.SESSION);
      await firebase.auth().signInWithEmailAndPassword(email, password);
    } catch (error) {
      console.error('Firebase login error:', error.code);
      const messages = {
        'auth/invalid-credential': 'Email hoặc mật khẩu không đúng.',
        'auth/user-not-found': 'Không tìm thấy tài khoản.',
        'auth/wrong-password': 'Mật khẩu không đúng.',
        'auth/invalid-email': 'Email không hợp lệ.',
        'auth/too-many-requests': 'Quá nhiều lần thử. Hãy thử lại sau.'
      };
      errorEl.textContent =
        messages[error.code] || 'Đăng nhập thất bại. Kiểm tra cấu hình Firebase.';
    }
  });

  $('registerBtn').addEventListener('click', () => {
    showModal(`
      <h2 id="modalTitle">Đăng ký tài khoản</h2>
      <p>Tạo tài khoản mới cho Smart Parking.</p>

      <form id="registerForm" class="modal-form">
        <div class="field">
          <label for="registerEmail">Email</label>
          <input id="registerEmail" type="email" required autocomplete="email" placeholder="Nhập email">
        </div>

        <div class="field">
          <label for="registerPassword">Mật khẩu</label>
          <input id="registerPassword" type="password" required minlength="6" autocomplete="new-password" placeholder="Ít nhất 6 ký tự">
        </div>

        <div class="field">
          <label for="registerConfirmPassword">Xác nhận mật khẩu</label>
          <input id="registerConfirmPassword" type="password" required minlength="6" autocomplete="new-password" placeholder="Nhập lại mật khẩu">
        </div>

        <p id="registerError" class="error-text" role="alert"></p>

        <div class="modal-actions">
          <button type="button" class="btn outline" id="registerCancel">Hủy</button>
          <button type="submit" class="btn primary">Tạo tài khoản</button>
        </div>
      </form>
    `, () => {
      $('registerCancel').onclick = closeModal;

      $('registerForm').onsubmit = async e => {
        e.preventDefault();
        const email = $('registerEmail').value.trim();
        const password = $('registerPassword').value;
        const confirmPassword = $('registerConfirmPassword').value;
        const errorEl = $('registerError');
        errorEl.textContent = '';

        if (password !== confirmPassword) {
          errorEl.textContent = 'Mật khẩu xác nhận không khớp.';
          return;
        }

        try {
          await firebase.auth().createUserWithEmailAndPassword(email, password);
          await firebase.auth().signOut();
          closeModal();
          $('loginError').textContent = 'Đăng ký thành công. Bạn có thể đăng nhập bằng tài khoản mới.';
          $('username').value = email;
          $('password').value = '';
        } catch (error) {
          console.error('Firebase registration error:', error.code);
          const messages = {
            'auth/email-already-in-use': 'Email này đã được đăng ký.',
            'auth/invalid-email': 'Email không hợp lệ.',
            'auth/weak-password': 'Mật khẩu quá yếu; hãy dùng ít nhất 6 ký tự.',
            'auth/operation-not-allowed': 'Firebase chưa bật phương thức đăng ký Email/Password.'
          };
          errorEl.textContent = messages[error.code] || 'Đăng ký thất bại. Vui lòng thử lại.';
        }
      };
    });
  });

  firebase.auth().onAuthStateChanged(async user => {
    const generation = ++authGeneration;
    firebaseReady = connected = false;
    subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
    const oldBanner = document.getElementById('fireAlarmBanner');
    if (oldBanner) oldBanner.remove();

    for (const side of ['in', 'out']) {
      finishCommand(side, false, 'Phiên đăng nhập đã thay đổi.');
      barrierState[side] = null;
      if (!user && cameraStreams[side]) disconnectCamera(side);
    }
    parkingSlotData = null;
    approvedMovements = {};
    if (!user) {
      $('appShell').classList.add('hidden');
      $('loginScreen').classList.remove('hidden');
      return;
    }

    try {
      const db = firebase.database();
      const cards = db.ref('cards');
      const occupancy = db.ref('parking');
      const [initialCards, initialParking] = await Promise.all([
        cards.once('value'), occupancy.once('value')
      ]);
      if (generation !== authGeneration) return;

      if (!initialCards.exists() && legacyCards.length &&
          !localStorage.getItem(STORAGE_KEY + '_cards_migrated')) {
        await cards.transaction(current => current === null ?
          Object.fromEntries(legacyCards.map(card => [card.id, card])) : undefined);
      }
      if (generation !== authGeneration) return;
      localStorage.setItem(STORAGE_KEY + '_cards_migrated', '1');

      const items = snapshot => Object.entries(snapshot.val() || {})
        .filter(([, item]) => item && typeof item === 'object')
        .map(([key, item]) => ({ ...item, id: item.id || key }));
      state.cards = items(initialCards);
      let parkingSignature;
      function applyParking(snapshot) {
        const parking = snapshot.val() || {};
        const signature = JSON.stringify([parking.capacity, parking.sessions, parking.pendingMovements]);
        if (signature === parkingSignature) return false;
        parkingSignature = signature;
        state.sessions = items(snapshot.child('sessions'));
        approvedMovements = parking.pendingMovements || {};
        state.capacity = Number.isInteger(parking.capacity) ? parking.capacity : 4;
        if ($('capacityInput') !== document.activeElement) $('capacityInput').value = state.capacity;
        return true;
      }
      applyParking(initialParking);
      historyChanged = recentChanged = true;
      firebaseReady = true;

      listen(cards, snapshot => {
        state.cards = items(snapshot);
        if (activePage === 'cards') scheduleRender();
      });
      listen(occupancy, snapshot => {
        if (!applyParking(snapshot)) return;
        renderBarriers();
        historyChanged = recentChanged = true;
        if (activePage !== 'cards') scheduleRender();
      });
      listen(db.ref('.info/serverTimeOffset'), snapshot => { serverOffset = snapshot.val() || 0; });
      listen(db.ref('.info/connected'), snapshot => {
        connected = snapshot.val() === true;
        renderBarriers();
      });

      for (const side of ['in', 'out']) {
        listen(db.ref(`parking/barriers/${side}/sync`), snapshot => {
          receiveBarrierState(side, snapshot.val());
        }, () => {
          barrierState[side] = null;
          renderBarriers();
        });
      }

      const watchRFID = (path, side) => listen(db.ref(path), snapshot => {
        const event = snapshot.val();
        if (!event?.eventId || event.direction !== side ||
            !Number.isFinite(event.receivedAt) || Math.abs(serverNow() - event.receivedAt) > 12000) return;
        const key = `smartParking_lastRFID_${side}`;
        if (sessionStorage.getItem(key) === event.eventId) return;
        sessionStorage.setItem(key, event.eventId);
        void processEsp32Event(event);
      });
      watchRFID('devices/esp32/rfid/in', 'in');
      watchRFID('devices/esp32/rfid/out', 'out');
      const movements = db.ref(movementPath);
      let latestMovements = {};
      function recoverPending() {
        if (!connected) return;
        const entries = Object.entries(latestMovements);
        const uncertain = entries.filter(([, movement]) =>
          movement.sessionId && !movement.confirmedAt && serverNow() - movement.recordedAt > 20000);
        const banner = $('recoveryNotice');
        banner.hidden = uncertain.length === 0;
        if (uncertain.length) {
          const summary = uncertain.map(([id, movement]) =>
            `${movement.side === 'in' ? 'Vào' : 'Ra'} · ${movement.plate} · ${id}`).join(' | ');
          banner.textContent = `Có lượt cần đối chiếu sau gián đoạn: ${summary}`;
        }
        entries.forEach(([id, movement]) => void restoreMovement(movements, id, movement));
      }
      listen(movements, snapshot => {
        latestMovements = snapshot.val() || {};
        recoverPending();
      }, error => {
        console.error('Không đọc được nhật ký khôi phục:', error);
        $('recoveryNotice').hidden = false;
        $('recoveryNotice').textContent = 'Không đọc được nhật ký khôi phục. Kiểm tra Firebase Rules.';
      });
      const recoveryTimer = setInterval(recoverPending, 10000);
      subscriptions.push(() => {
        clearInterval(recoveryTimer);
        $('recoveryNotice').hidden = true;
      });
      listen(db.ref('parking/slots'), snapshot => receiveParkingSlots(snapshot.val()));

      // Lắng nghe trạng thái báo cháy từ ESP32 và hiển thị nút xác nhận hết cháy
      listen(db.ref('parking/fireAlarm'), snapshot => {
        const fire = snapshot.val();
        let banner = document.getElementById('fireAlarmBanner');
        if (fire?.active) {
          if (!banner) {
            banner = document.createElement('div');
            banner.id = 'fireAlarmBanner';
            Object.assign(banner.style, {
              position: 'fixed', top: '0', left: '0', right: '0', zIndex: '10000',
              background: '#dc2626', color: '#fff', padding: '14px 20px',
              display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '16px',
              fontWeight: '600', boxShadow: '0 4px 12px rgba(0,0,0,0.3)'
            });
            banner.innerHTML = `
              <span>🚨 CẢNH BÁO CHÁY! Hệ thống đã mở và khóa toàn bộ Barrier thoát hiểm.</span>
              <button id="confirmFireClearBtn" style="background:#fff;color:#dc2626;border:none;padding:8px 14px;border-radius:6px;font-weight:700;cursor:pointer;">
                Xác nhận hết cháy
              </button>
            `;
            document.body.appendChild(banner);
            document.getElementById('confirmFireClearBtn').onclick = async () => {
              await saveChanges({ 'parking/fireAlarm/active': false });
              showToast('Đã gửi lệnh xác nhận hết cháy xuống ESP32.');
            };
          }
        } else if (banner) {
          banner.remove();
        }
      });

      login();
    } catch (error) {
      if (generation !== authGeneration) return;
      firebaseReady = false;
      console.error('Firebase đồng bộ thất bại:', error);
      $('appShell').classList.add('hidden');
      $('loginScreen').classList.remove('hidden');
      subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
      $('loginError').textContent = 'Không thể đồng bộ dữ liệu. Hãy kiểm tra Firebase Rules và kết nối mạng.';
    }
  });

  $('logoutBtn').addEventListener('click', () =>
    showModal(
      `<h2 id="modalTitle">Xác nhận đăng xuất</h2>
       <p>Bạn có muốn đăng xuất?</p>
       <div class="modal-actions">
         <button class="btn outline" id="logoutNo">Không</button>
         <button class="btn primary" id="logoutYes">Có, đăng xuất</button>
       </div>`,
      () => {
        $('logoutNo').onclick = closeModal;
        $('logoutYes').onclick = async () => {
          try {
            await firebase.auth().signOut();
            closeModal();
            $('password').value = '';
          } catch (error) {
            console.error('Firebase logout error:', error);
            showToast('Đăng xuất thất bại. Hãy thử lại.');
          }
        };
      }
    )
  );

  document.querySelectorAll('.nav-item').forEach(b=>b.addEventListener('click',()=>switchPage(b.dataset.page)));
  document.querySelectorAll('[data-goto]').forEach(b=>b.addEventListener('click',()=>switchPage(b.dataset.goto)));
  $('mobileMenu').addEventListener('click',()=>$('sidebar').classList.toggle('open'));
  $('modalX').addEventListener('click',closeModal);
  $('modalBackdrop').addEventListener('click',e=>{if(e.target===$('modalBackdrop'))closeModal();});

  function barrierOnline(side) {
    const report = barrierState[side];
    return firebaseReady && connected && !!report?.bootId &&
      Number.isFinite(report.updatedAt) && Number.isFinite(report.uptimeMs) &&
      Math.abs(serverNow() - report.updatedAt) < 9000;
  }

  function renderBarriers() {
    for (const side of ['in', 'out']) {
      const el = $(`${side}BarrierState`);
      const pending = pendingCommands[side];
      const report = barrierState[side];
      const online = barrierOnline(side);
      const label = online ? (report.open ? 'Đang mở' : 'Đang đóng') :
        (report ? 'Mất kết nối' : 'Chờ ESP32');
      const text = pending ? `${label} · Chờ xác nhận` : label;
      if (el.textContent !== text) el.textContent = text;
      const style = `state-pill ${online ? (report.open ? 'open' : 'closed') : 'unknown'}`;
      if (el.className !== style) el.className = style;
      $(`${side}Close`).disabled = !online || !!pending;
      $(`${side}Open`).disabled = !online || !!pending || (side === 'in' && freeCount() === 0);
    }
  }

  function finishCommand(side, success, message) {
    const pending = pendingCommands[side];
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingCommands[side] = null;
    renderBarriers();
    if (success) pending.resolve();
    else pending.reject(new Error(message));
  }

  function receiveBarrierState(side, report) {
    if (report?.approachId !== barrierState[side]?.approachId) {
      pendingPlate[side] = '';
      detectedPlates[side] = {};
    }
    barrierState[side] = report && typeof report.open === 'boolean' ? report : null;
    const pending = pendingCommands[side];
    if (pending && report?.bootId !== pending.bootId) {
      finishCommand(side, false, 'ESP32 đã đổi phiên kết nối.');
    } else if (pending && report.commandId === pending.id) {
      if (pending.eventId && ['expired', 'noVehicle', 'invalid', 'blocked'].includes(report.result)) {
        void firebase.database().ref(`${movementPath}/${pending.eventId}`).remove().catch(console.error);
      }
      const message = report.result === 'noVehicle' ? 'Xe đã rời vùng nhận diện của cổng.' :
        report.result === 'blocked' ? 'Barie đang giữ mở, có báo cháy hoặc cảm biến còn phát hiện xe.' :
        'ESP32 không thực hiện lệnh.';
      finishCommand(side, report.result === 'applied', message);
    }
    renderBarriers();
  }

  async function sendBarrierCommand(side, action, eventId = '', movement = null, approachId = '') {
    if (!barrierOnline(side)) throw new Error('Chưa kết nối được với ESP32.');
    if (pendingCommands[side]) throw new Error('Cổng đang xử lý lệnh khác.');
    const report = barrierState[side];
    const id = crypto.randomUUID();
    if (movement) {
      const parking = firebase.database().ref('parking');
      let reason = 'Lượt quẹt này đã được ghi vào nhật ký.';
      const prepared = await parking.transaction(current => {
        const data = current || {};
        const pending = data.pendingMovements || {};
        if (pending[eventId]) return;
        if (side === 'in') {
          const occupied = occupiedVehicles(data);
          if (occupied.length >= (data.capacity ?? 4)) {
            reason = 'Bãi đã đầy. Không thể nhận thêm xe.';
            return;
          }
          if (occupied.some(session => normalizeUID(session.uid) === normalizeUID(movement.session.uid) ||
            normalizePlate(session.plate) === normalizePlate(movement.plate))) {
            reason = 'Thẻ hoặc biển số đã có lượt trong bãi.';
            return;
          }
        } else if (!data.sessions?.[movement.sessionId] || data.sessions[movement.sessionId].exitAt ||
            Object.values(pending).some(move => move?.side === 'out' && move.sessionId === movement.sessionId)) {
          reason = 'Lượt ra đã được duyệt hoặc đã hoàn tất.';
          return;
        }
        return {
          ...data, pendingMovements: {
            ...pending, [eventId]: { ...movement, side, commandId: id, recordedAt: serverNow() }
          }
        };
      }, undefined, false);
      if (!prepared.committed) throw new Error(reason);
      approvedMovements = prepared.snapshot.child('pendingMovements').val() || {};
      scheduleRender();
      renderBarriers();
      if (barrierState[side]?.bootId !== report.bootId || !barrierOnline(side) || pendingCommands[side]) {
        await parking.child(`pendingMovements/${eventId}`).remove();
        throw new Error('Cổng vừa mất kết nối hoặc đang xử lý lệnh khác.');
      }
    }
    const timestamp = serverNow();
    const deadline = String((report.uptimeMs + Math.max(0, timestamp - report.updatedAt) + 8000) >>> 0);
    const command = { action, commandId: id, bootId: report.bootId, timestamp, deadline, eventId, approachId };
    const acknowledgment = new Promise((resolve, reject) => {
      const timer = setTimeout(() => finishCommand(side, false, 'Hết thời gian chờ ESP32 xác nhận.'), 9000);
      pendingCommands[side] = { id, eventId, bootId: report.bootId, timer, resolve, reject };
    });
    renderBarriers();

    const ref = firebase.database().ref(`parking/barriers/${side}/command`);
    ref.transaction(current => {
      if (!current || current.bootId !== report.bootId) return command;
      if (eventId && current.eventId === eventId) return;
      const age = serverNow() - current.timestamp;
      if (current.commandId !== barrierState[side]?.commandId && age < 8500) return;
      return command;
    }, undefined, false).then(result => {
      if (!result.committed && movement) {
        void firebase.database().ref(`${movementPath}/${eventId}`).remove().catch(console.error);
      }
      if (!result.committed && pendingCommands[side]?.id === id) {
        finishCommand(side, false, 'Cổng đang xử lý lệnh khác hoặc thẻ đã được xử lý.');
      }
    }).catch(error => {
      console.error('Gửi lệnh barrier thất bại:', error);
      if (pendingCommands[side]?.id === id) finishCommand(side, false, 'Không gửi được lệnh lên Firebase.');
    });
    return acknowledgment;
  }

  async function setBarrier(side, open) {
    try {
      if (side === 'in' && open && freeCount() === 0) throw new Error('Bãi đã đầy.');
      await sendBarrierCommand(side, open ? 'open' : 'close');
      showToast(`ESP32 đã ${open ? 'mở' : 'đóng'} barrier ${side.toUpperCase()}.`);
    } catch (error) {
      showToast(error.message);
    }
  }

  setInterval(() => { if (firebaseReady) renderBarriers(); }, 1000);

  $('inOpen').onclick=()=>setBarrier('in',true);$('inClose').onclick=()=>setBarrier('in',false);$('outOpen').onclick=()=>setBarrier('out',true);$('outClose').onclick=()=>setBarrier('out',false);
  $('saveCapacity').onclick = async () => {
    const n = Number($('capacityInput').value);
    if (!Number.isInteger(n) || n < 1 || n > 4) { showToast('Sức chứa phải từ 1 đến 4 chỗ.'); return; }
    try {
      const result = await firebase.database().ref('parking').transaction(data => {
        if (n >= occupiedVehicles(data).length) return { ...data, capacity: n };
      }, undefined, false);
      showToast(result.committed ? 'Đã cập nhật sức chứa.' : 'Sức chứa nhỏ hơn số lượt đã duyệt.');
    } catch (error) {
      showToast('Không cập nhật được sức chứa.');
    }
  };

  function renderHome(){
    const occupied = insideCount(), free = freeCount();
    $('homeFreeCount').textContent = free ? `${free} chỗ trống` : `ĐẦY · ${occupied}/${state.capacity}`;
    $('homeFreeBig').textContent = free;
    $('homeOccupiedCount').textContent = occupied;
    $('homeFreeCount2').textContent = free;
    $('occupancyFill').style.width=`${Math.min(100,occupied/state.capacity*100)}%`;
    if (recentChanged) {
      recentChanged = false;
      const recent = [...state.sessions]
        .sort((a, b) => new Date(b.exitAt || b.entryAt) - new Date(a.exitAt || a.entryAt))
        .slice(0, 4);
      $('recentRows').innerHTML = recent.length ? recent.map(s => `<tr><td><b>${esc(s.plate)}</b></td><td><span class="tag ${s.exitAt?'out':'in'}">${s.exitAt?'Xe ra':'Xe vào'}</span></td><td>${esc(fmt(s.exitAt||s.entryAt))}</td></tr>`).join('') :
        '<tr><td colspan="3" class="empty-cell">Chưa có dữ liệu xe.</td></tr>';
    }
    renderParkingSlots();
  }

  function renderCards(){
    const q=($('cardSearch').value||'').trim().toLowerCase();
    const cards=state.cards.filter(c=>[c.uid,c.name,c.plate,typeName(c.type)].some(v=>String(v||'').toLowerCase().includes(q)));
    $('cardCountLabel').textContent=`${state.cards.length} thẻ`;
    $('cardRows').innerHTML=cards.length?cards.map(c=>`<tr><td><b>${esc(c.name)}</b></td><td>${esc(c.uid)}</td><td>${esc(c.plate)}</td><td><span class="tag ${c.type}">${typeName(c.type)}</span></td><td><span class="tag ${c.active?'active':'inactive'}">${c.active?'Hoạt động':'Không hoạt động'}</span></td><td><div class="action-group"><button class="mini-btn" data-edit="${esc(c.id)}">Sửa</button><button class="mini-btn ${c.active?'danger':'success'}" data-toggle="${esc(c.id)}">${c.active?'Khóa':'Mở khóa'}</button><button class="mini-btn danger" data-delete="${esc(c.id)}">Xóa</button></div></td></tr>`).join(''):'<tr><td colspan="6" class="empty-cell">Không có thẻ phù hợp.</td></tr>';
    $('cardRows').querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>openEditCard(b.dataset.edit));
    $('cardRows').querySelectorAll('[data-toggle]').forEach(button => {
      button.onclick = async () => {
        const card = state.cards.find(item => item.id === button.dataset.toggle);
        if (!card) return;
        const active = !card.active;
        if (await saveChanges({ [`cards/${card.id}/active`]: active })) {
          showToast(active ? 'Đã mở khóa thẻ.' : 'Đã khóa thẻ.');
        }
      };
    });
    $('cardRows').querySelectorAll('[data-delete]').forEach(b=>b.onclick=()=>showModal(`<h2 id="modalTitle">Xóa thẻ?</h2><p>Bạn có chắc muốn xóa thẻ <b>${esc(state.cards.find(c=>c.id===b.dataset.delete)?.uid||'')}</b>? Hành động này không thể hoàn tác.</p><div class="modal-actions"><button class="btn outline" id="cancelDelete">Hủy</button><button class="btn primary" id="confirmDelete">Xóa thẻ</button></div>`,()=>{$('cancelDelete').onclick=closeModal;$('confirmDelete').onclick=async()=>{if(await saveChanges({[`cards/${b.dataset.delete}`]:null})){closeModal();showToast('Đã xóa thẻ.');}};}));
  }
  $('cardSearch').addEventListener('input',renderCards);

  function uniqueError(uid,plate,excludeId=''){const u=state.cards.find(c=>c.id!==excludeId&&c.uid.trim().toLowerCase()===uid.trim().toLowerCase());if(u)return 'UID thẻ đã tồn tại.';if(plate){const p=state.cards.find(c=>c.id!==excludeId&&c.plate&&c.plate.trim().toLowerCase()===plate.trim().toLowerCase());if(p)return 'Biển số đã đăng kí.';}return '';}
  $('cardForm').addEventListener('submit',async e=>{e.preventDefault();const card={id:crypto.randomUUID?crypto.randomUUID():String(Date.now()),uid:$('cardUid').value.trim(),name:$('cardName').value.trim(),plate:$('cardPlate').value.trim().toUpperCase(),type:$('cardType').value,active:true};const err=uniqueError(card.uid,card.plate);if(err){$('cardFormMessage').textContent=err;$('cardFormMessage').className='form-message error';return;}if(!await saveChanges({[`cards/${card.id}`]:card}))return;$('cardForm').reset();$('cardType').value='resident';$('cardFormMessage').textContent='Đã thêm thẻ thành công.';$('cardFormMessage').className='form-message';showToast('Đã thêm thẻ.');});
  
  function openEditCard(id){const c=state.cards.find(x=>x.id===id);if(!c)return;showModal(`<h2 id="modalTitle">Sửa thông tin thẻ</h2><p>Cập nhật UID, tên, phân loại và biển số xe.</p><form id="editCardForm" class="modal-form"><div class="field"><label for="editUid">UID thẻ</label><input id="editUid" required value="${esc(c.uid)}"></div><div class="field"><label for="editName">Tên thẻ</label><input id="editName" required value="${esc(c.name)}"></div><div class="field"><label for="editPlate">Biển số xe</label><input id="editPlate" required value="${esc(c.plate)}"></div><div class="field"><label for="editType">Phân loại</label><select id="editType"><option value="resident" ${c.type==='resident'?'selected':''}>Cư dân</option><option value="guest" ${c.type==='guest'?'selected':''}>Khách</option></select></div><p id="editError" class="error-text"></p><div class="modal-actions"><button type="button" class="btn outline" id="editCancel">Hủy</button><button class="btn primary" type="submit">Lưu thay đổi</button></div></form>`,()=>{$('editCancel').onclick=closeModal;$('editCardForm').onsubmit=async e=>{e.preventDefault();const uid=$('editUid').value.trim(),plate=$('editPlate').value.trim().toUpperCase(),err=uniqueError(uid,plate,id);if(err){$('editError').textContent=err;return;}const fields={uid,name:$('editName').value.trim(),plate,type:$('editType').value};const updates=Object.fromEntries(Object.entries(fields).map(([field,value])=>[`cards/${id}/${field}`,value]));if(await saveChanges(updates)){closeModal();showToast('Đã cập nhật thẻ.');}};});}

  function duration(entry,exit){if(!exit)return 'Đợi cập nhật';const mins=Math.max(0,Math.floor((new Date(exit)-new Date(entry))/60000));const h=Math.floor(mins/60),m=mins%60;return h?`${h} giờ ${m} phút`:`${m} phút`;}
  function renderHistory(){
    const q=($('historySearch').value||'').trim().toLowerCase();
    const list=[...state.sessions].sort((a,b)=>new Date(b.entryAt)-new Date(a.entryAt)).filter(s=>[s.uid,s.name,s.plate,typeName(s.type)].some(v=>String(v||'').toLowerCase().includes(q)));
    $('historyRows').innerHTML=list.length?list.map((s,i)=>{const payment=s.type==='resident'?'<span class="subtle">—</span>':s.paid?'<span class="paid-label">Đã thanh toán</span>':s.exitAt?`<div class="payment-actions"><button class="pay-btn confirm" data-pay="${esc(s.id)}">Xác nhận</button><button class="pay-btn" data-qr="${esc(s.id)}">Mã QR</button></div>`:'<span class="subtle">Chờ xe ra</span>';return `<tr><td>${i+1}</td><td>${esc(s.uid)}</td><td>${esc(s.name)}</td><td><b>${esc(s.plate)}</b></td><td><span class="tag ${s.type}">${typeName(s.type)}</span></td><td>${esc(fmt(s.entryAt))}</td><td>${s.exitAt?esc(fmt(s.exitAt)):'<span class="subtle">Đợi cập nhật</span>'}</td><td>${esc(duration(s.entryAt,s.exitAt))}</td><td>${payment}</td></tr>`;}).join(''):'<tr><td colspan="9" class="empty-cell">Chưa có lịch sử gửi xe.</td></tr>';
    $('historyRows').querySelectorAll('[data-pay]').forEach(b=>b.onclick=()=>markPaid(b.dataset.pay));
    $('historyRows').querySelectorAll('[data-qr]').forEach(b=>b.onclick=()=>showQR(b.dataset.qr));
  }
  async function markPaid(id) {
    const session = state.sessions.find(item => item.id === id);
    if (!session?.exitAt || session.paid) return;
    const updates = { [`parking/sessions/${id}/paid`]: true };
    if (await saveChanges(updates)) showToast('Đã xác nhận thanh toán.');
  }
  function showQR(id){const s=state.sessions.find(x=>x.id===id);if(!s)return;showModal(`<h2 id="modalTitle">Mã QR thanh toán</h2><p class="qr-caption">Mã minh họa cho lượt gửi xe của <b>${esc(s.plate)}</b>.</p><div class="qr-code" role="img" aria-label="Mã QR minh họa"></div><div class="qr-caption">UID: ${esc(s.uid)} · ${esc(duration(s.entryAt,s.exitAt))}</div><p class="qr-caption">Đây là QR minh họa, chưa tích hợp cổng thanh toán.</p><div class="modal-actions"><button class="btn outline" id="qrClose">Đóng</button><button class="btn primary" id="qrPaid">Xác nhận đã thanh toán</button></div>`,()=>{$('qrClose').onclick=closeModal;$('qrPaid').onclick=()=>{closeModal();markPaid(id);};});}
  $('historySearch').addEventListener('input',renderHistory);
  $('exportHistory').onclick=()=>exportCSV('lich_su_gui_xe.csv',[['STT','UID','Tên','Biển số','Phân loại','Thời gian vào','Thời gian ra','Thời lượng gửi','Thanh toán'],...state.sessions.map((s,i)=>[i+1,s.uid,s.name,s.plate,typeName(s.type),fmt(s.entryAt),fmt(s.exitAt),duration(s.entryAt,s.exitAt),s.type==='resident'?'':s.paid?'Đã thanh toán':s.exitAt?'Chưa thanh toán':'Chờ xe ra'])]);
  function exportCSV(filename,rows){const csv=rows.map(r=>r.map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(',')).join('\r\n');const blob=new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8;'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=filename;a.click();URL.revokeObjectURL(a.href);}

  function renderDashboard(){
    const sessions=state.sessions, today=dateKey(new Date());
    $('statInside').textContent=insideCount();$('statFree').textContent=freeCount();$('statIn').textContent=sessions.length;$('statOut').textContent=sessions.filter(s=>s.exitAt).length;$('statGuestToday').textContent=sessions.filter(s=>s.type==='guest'&&dateKey(s.entryAt)===today).length;
    if(!window.Chart || !historyChanged)return;
    historyChanged = false;
    const days=[];for(let i=6;i>=0;i--){const d=new Date();d.setDate(d.getDate()-i);days.push(d);}
    const labels=days.map(d=>d.toLocaleDateString('vi-VN',{day:'2-digit',month:'2-digit'}));
    const inData=days.map(d=>sessions.filter(s=>dateKey(s.entryAt)===dateKey(d)).length);
    const outData=days.map(d=>sessions.filter(s=>s.exitAt&&dateKey(s.exitAt)===dateKey(d)).length);
    const types=[sessions.filter(s=>s.type==='resident').length,sessions.filter(s=>s.type==='guest').length];
    const c1=$('movementChart').getContext('2d'),c2=$('typeChart').getContext('2d');
    if (movementChart && typeChart) {
      movementChart.data.labels = labels;
      movementChart.data.datasets[0].data = inData;
      movementChart.data.datasets[1].data = outData;
      typeChart.data.datasets[0].data = types;
      movementChart.update('none');
      typeChart.update('none');
      return;
    }
    movementChart=new Chart(c1,{type:'bar',data:{labels,datasets:[{label:'Xe vào',data:inData,backgroundColor:'#315fe9',borderRadius:5},{label:'Xe ra',data:outData,backgroundColor:'#24ae82',borderRadius:5}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'bottom'}},scales:{y:{beginAtZero:true,ticks:{precision:0}}}}});
    typeChart=new Chart(c2,{type:'doughnut',data:{labels:['Cư dân','Khách'],datasets:[{data:types,backgroundColor:['#315fe9','#f0ae45'],borderWidth:0}]},options:{responsive:true,maintainAspectRatio:false,cutout:'67%',plugins:{legend:{position:'bottom'}}}});
  }
 
  // Xử lý sự kiện quẹt thẻ RFID từ ESP32 + tự điền UID khi ở trang Quản lí thẻ
  async function processEsp32Event(event) {
    const uid = String(event.uid || "").trim().toUpperCase();
    const direction = String(event.direction || "").toLowerCase();

    if (!uid || !["in", "out"].includes(direction)) return;

    // 1. Nếu đang mở modal Sửa thẻ -> điền UID vào ô editUid
    const editUidInput = $('editUid');
    if (editUidInput && !$('modalBackdrop').classList.contains('hidden')) {
      editUidInput.value = uid;
      editUidInput.focus();
      showToast(`Đã quét UID thẻ mới: ${uid}`);
      return;
    }

    // 2. Nếu đang đứng ở trang "Quản lí thẻ" -> tự động điền UID vào ô cardUid để thêm thẻ nhanh
    const cardsPage = $('page-cards');
    const cardUidInput = $('cardUid');
    if (cardsPage && cardsPage.classList.contains('active') && cardUidInput) {
      cardUidInput.value = uid;
      cardUidInput.focus();

      cardUidInput.style.borderColor = '#24ae82';
      cardUidInput.style.boxShadow = '0 0 0 3px rgba(36, 174, 130, 0.2)';
      setTimeout(() => {
        cardUidInput.style.borderColor = '';
        cardUidInput.style.boxShadow = '';
      }, 1200);

      const existed = state.cards.find(c => String(c.uid || "").trim().toUpperCase() === uid);
      if (existed) {
        showToast(`Lưu ý: Thẻ ${uid} đã tồn tại (${existed.name}).`);
      } else {
        showToast(`Đã nhận mã thẻ: ${uid}. Hãy nhập tên/biển số và bấm Thêm!`);
      }
      return;
    }

    // 3. Nếu đang ở các trang khác -> xử lý luồng xe VÀO / RA bình thường
    const card = state.cards.find(
      c => String(c.uid || "").trim().toUpperCase() === uid
    );

    if (!card) {
      showToast("Thẻ RFID chưa đăng ký trong hệ thống: " + uid);
      return;
    }

    if (!card.active) {
      showToast("Thẻ đã bị khóa: " + uid);
      return;
    }

    const camData = detectedPlates[direction];
    const isRecentCam = event.approachId && camData.approachId === event.approachId &&
      barrierState[direction]?.vehicle && barrierState[direction]?.approachId === event.approachId &&
      camData.norm && camData.confirmedAt <= event.receivedAt && (Date.now() - camData.time < 15000);

    if (!isRecentCam) {
      showToast(`Chưa nhận diện được biển số xe tại cổng ${direction === 'in' ? 'VÀO' : 'RA'}!`);
      return;
    }

    if (direction === "in") {
      if (currentSessions().some(s => normalizeUID(s.uid) === uid)) {
        showToast("Thẻ này đang có xe trong bãi.");
        return;
      }

      if (freeCount() <= 0) {
        showToast("Bãi đã đầy. Không thể nhận thêm xe.");
        return;
      }

      let finalPlate = "";

      if (card.type === "resident") {
        const cardPlateNorm = normalizePlate(card.plate);
        if (camData.norm !== cardPlateNorm) {
          showToast(`Sai biển số cư dân! Thẻ đăng ký ${card.plate} nhưng camera quét ${camData.plate}.`);
          return;
        }
        finalPlate = card.plate;
      } else {
        if (currentSessions().some(s => normalizePlate(s.plate) === camData.norm)) {
          showToast(`Xe ${camData.plate} hiện đang ở trong bãi.`);
          return;
        }
        finalPlate = camData.plate;
      }

      const sessionId = event.eventId;
      const session = {
        id: sessionId,
        uid: card.uid,
        name: card.name,
        plate: finalPlate,
        type: card.type,
        entryAt: null,
        exitAt: null,
        paid: false
      };

      try {
        await sendBarrierCommand('in', 'open', event.eventId, { sessionId, session, plate: finalPlate }, event.approachId);
        if (card.type === "guest") {
          await saveChanges({ [`cards/${card.id}/plate`]: finalPlate });
        }
        showToast(`ESP32 đã mở cổng VÀO cho xe ${finalPlate}.`);
      } catch (error) {
        showToast(error.message);
      }
      return;
    }

    const session = [...state.sessions]
      .reverse()
      .find(s => normalizeUID(s.uid) === uid && !s.exitAt);

    if (!session) {
      showToast("Không tìm thấy lượt gửi xe đang hoạt động của thẻ này.");
      return;
    }

    const sessionPlateNorm = String(session.plate || "").replace(/[^A-Z0-9]/g, "").toUpperCase();
    if (camData.norm !== sessionPlateNorm) {
      showToast(`Sai biển số khi ra! Lúc vào là ${session.plate} nhưng camera quét ${camData.plate}.`);
      return;
    }

    try {
      await sendBarrierCommand('out', 'open', event.eventId, { sessionId: session.id, plate: session.plate }, event.approachId);
      showToast(`ESP32 đã mở cổng RA cho xe ${session.plate}.`);
    } catch (error) {
      showToast(error.message);
    }
  }

  function receiveParkingSlots(data) {
    const values = [1, 2, 3, 4].map(n => data?.[`slot${n}`]);
    if (parkingSlotData && values.every((value, i) => value === parkingSlotData[i])) return;
    parkingSlotData = values;
    if (activePage === 'home' || activePage === 'dashboard') scheduleRender();
  }

  function renderParkingSlots() {
    const values = parkingSlotData || [];
    for (let i = 0; i < 4; i++) {
      const state = values[i];
      const slot = $(`slot${i + 1}Status`);
      const label = state === true ? 'Đang có xe' : state === false ? 'Còn trống' : 'Chờ cảm biến';
      if (slot.textContent !== label) slot.textContent = label;
      slot.parentElement.dataset.state = state === true ? 'occupied' : state === false ? 'available' : 'unknown';
    }
  }

  const cameraStreams = { in: null, out: null };
  const autoScanTimers = { in: null, out: null };
  const scanRequests = { in: null, out: null };
  const scanCanvas = { in: document.createElement('canvas'), out: document.createElement('canvas') };
  const pendingPlate = { in: '', out: '' };
  const detectedPlates = {
    in: { plate: '', norm: '', time: 0 },
    out: { plate: '', norm: '', time: 0 }
  };
  const cameraMemoryKey = 'smartParking_cameraChoices_v1';

  function cameraEls(side) {
    const p = side === 'in' ? 'camIn' : 'camOut';
    return {
      select: $(p + 'Select'), video: $(p + 'Video'), view: $(p + 'View'),
      status: $(p + 'Status'), help: $(p + 'Help'), refresh: $(p + 'Refresh'),
      connect: $(p + 'Connect'), disconnect: $(p + 'Disconnect')
    };
  }

  function cameraStatus(side, text, kind = '') {
    const e = cameraEls(side);
    e.status.className = 'camera-status' + (kind ? ' ' + kind : '');
    e.status.innerHTML = '<i></i> ' + esc(text);
  }

  function loadCameraChoices() {
    try { return JSON.parse(localStorage.getItem(cameraMemoryKey) || '{}'); } catch { return {}; }
  }

  function saveCameraChoice(side, id) {
    const choices = loadCameraChoices();
    choices[side] = id;
    localStorage.setItem(cameraMemoryKey, JSON.stringify(choices));
  }

  async function refreshCameras(side, requestPermission = false) {
    const e = cameraEls(side);
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      e.help.textContent = 'Trình duyệt không hỗ trợ camera hoặc trang chưa chạy trên localhost/HTTPS.';
      cameraStatus(side, 'Không hỗ trợ', 'error');
      return;
    }
    try {
      if (requestPermission) {
        const temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        temp.getTracks().forEach(t => t.stop());
      }
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      const prior = loadCameraChoices()[side];
      e.select.innerHTML = '';
      if (!devices.length) {
        e.select.add(new Option('Không tìm thấy camera', ''));
        e.help.textContent = 'Không phát hiện camera. Kiểm tra dây USB và quyền camera.';
        cameraStatus(side, 'Không tìm thấy', 'error');
        return;
      }
      devices.forEach((d, i) => e.select.add(new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
      if (prior && devices.some(d => d.deviceId === prior)) e.select.value = prior;
      else if (devices.length > 1) e.select.selectedIndex = side === 'in' ? 0 : 1;
      saveCameraChoice(side, e.select.value);
      e.help.textContent = `Tìm thấy ${devices.length} camera. Nhấn Kết nối để bật tự động nhận diện.`;
      cameraStatus(side, cameraStreams[side] ? 'Đang kết nối' : 'Sẵn sàng');
    } catch (err) {
      e.help.textContent = err.name === 'NotAllowedError' ? 'Bạn chưa cấp quyền truy cập camera.' : 'Không thể quét camera: ' + err.message;
      cameraStatus(side, 'Lỗi quyền truy cập', 'error');
    }
  }

  async function handleRecognizedPlate(side, rawPlate, approachId) {
    const plate = String(rawPlate).trim().toUpperCase();
    const norm = plate.replace(/[^A-Z0-9]/g, '');
    if (!norm) return;

    const previous = detectedPlates[side];
    const confirmedAt = previous.approachId === approachId && previous.norm === norm ?
      previous.confirmedAt : serverNow();
    detectedPlates[side] = { plate, norm, time: Date.now(), confirmedAt, approachId };

    const cardPlateInput = $('cardPlate');
    if (side === 'in' && activePage === 'cards' && cardPlateInput && !cardPlateInput.value) cardPlateInput.value = plate;
  }

  async function autoScanTick(side) {
    const e = cameraEls(side);
    const stream = cameraStreams[side];
    if (scanRequests[side] || !stream || e.video.hidden || !e.video.videoWidth) return;

    const gate = barrierState[side];
    if (!barrierOnline(side) || !gate?.vehicle || !gate.approachId || gate.open) {
      e.help.textContent = 'Chờ xe vào vùng cảm biến cổng…';
      return;
    }
    const approachId = gate.approachId;

    const controller = new AbortController();
    scanRequests[side] = controller;
    const timeout = setTimeout(() => controller.abort(), 4500);
    const setHelp = message => { if (e.help.textContent !== message) e.help.textContent = message; };
    try {
      const canvas = scanCanvas[side];
      const scale = Math.min(1, 960 / Math.max(e.video.videoWidth, e.video.videoHeight));
      const width = Math.round(e.video.videoWidth * scale);
      const height = Math.round(e.video.videoHeight * scale);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      canvas.getContext('2d').drawImage(e.video, 0, 0, width, height);

      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
      if (!blob || stream !== cameraStreams[side]) return;
      const formData = new FormData();
      formData.append('file', blob, 'frame.jpg');
      formData.append('side', side);

      const res = await fetch('http://localhost:8000/api/scan-plate', {
        method: 'POST', body: formData, signal: controller.signal
      });
      if (!res.ok) throw new Error(`API ${res.status}`);
      const data = await res.json();
      if (stream !== cameraStreams[side] || approachId !== barrierState[side]?.approachId || barrierState[side]?.open) return;
      const plate = data.license_plate || data.plate;
      if (data.status !== 'success' || !plate) {
        pendingPlate[side] = '';
        setHelp('Đang tìm biển số…');
        return;
      }

      const norm = String(plate).replace(/[^A-Z0-9]/gi, '').toUpperCase();
      if (pendingPlate[side] === norm) {
        setHelp(`Đã nhận diện: ${plate} · Chờ quẹt thẻ RFID`);
        await handleRecognizedPlate(side, plate, approachId);
      } else {
        pendingPlate[side] = norm;
        setHelp(`Đang xác nhận biển số: ${plate}…`);
      }
    } catch {
      if (stream === cameraStreams[side]) {
        pendingPlate[side] = '';
        setHelp('Chưa nhận được phản hồi từ API YOLO trên cổng 8000.');
      }
    } finally {
      clearTimeout(timeout);
      if (scanRequests[side] === controller) scanRequests[side] = null;
    }
  }

  async function connectCamera(side) {
    const e = cameraEls(side);
    if (!e.select.value) { await refreshCameras(side, true); if (!e.select.value) return; }
    if (!navigator.mediaDevices?.getUserMedia) {
      e.help.textContent = 'Hãy mở giao diện bằng localhost hoặc HTTPS.';
      cameraStatus(side, 'Không thể kết nối', 'error');
      return;
    }
    try {
      if (cameraStreams[side]) cameraStreams[side].getTracks().forEach(t => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: e.select.value } }, audio: false });
      cameraStreams[side] = stream;
      e.video.srcObject = stream;
      e.video.hidden = false;
      const placeholder = e.view.querySelector('.camera-placeholder');
      if (placeholder) placeholder.hidden = true;
      await e.video.play();

      e.disconnect.disabled = false;
      e.connect.disabled = true;
      e.help.textContent = 'Đang tự động quét biển số…';
      cameraStatus(side, 'Đang tự động quét', 'connected');
      saveCameraChoice(side, e.select.value);

      clearInterval(autoScanTimers[side]);
      autoScanTimers[side] = setInterval(() => autoScanTick(side), 600);
    } catch (err) {
      e.video.hidden = true;
      const placeholder = e.view.querySelector('.camera-placeholder');
      if (placeholder) placeholder.hidden = false;
      e.help.textContent = err.name === 'NotAllowedError' ? 'Bạn cần cho phép trình duyệt sử dụng camera.' : 'Kết nối camera thất bại: ' + err.message;
      cameraStatus(side, 'Kết nối thất bại', 'error');
    }
  }

  function disconnectCamera(side) {
    const e = cameraEls(side);
    clearInterval(autoScanTimers[side]);
    autoScanTimers[side] = null;
    scanRequests[side]?.abort();
    scanRequests[side] = null;
    pendingPlate[side] = '';
    detectedPlates[side] = { plate: '', norm: '', time: 0 };

    if (cameraStreams[side]) cameraStreams[side].getTracks().forEach(t => t.stop());
    cameraStreams[side] = null;
    e.video.srcObject = null;
    e.video.hidden = true;
    const placeholder = e.view.querySelector('.camera-placeholder');
    if (placeholder) placeholder.hidden = false;
    e.disconnect.disabled = true;
    e.connect.disabled = false;
    cameraStatus(side, 'Chưa kết nối');
    e.help.textContent = 'Camera đã ngắt kết nối.';
  }

  ['in', 'out'].forEach(side => {
    const e = cameraEls(side);
    e.refresh.onclick = () => refreshCameras(side, true);
    e.connect.onclick = () => connectCamera(side);
    e.disconnect.onclick = () => disconnectCamera(side);
    e.select.onchange = () => {
      saveCameraChoice(side, e.select.value);
      if (cameraStreams[side]) disconnectCamera(side);
      e.help.textContent = 'Đã chọn camera. Nhấn Kết nối để bật tự động nhận diện.';
    };
  });

  if (navigator.mediaDevices?.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => ['in', 'out'].forEach(side => refreshCameras(side, false)));
  }
  ['in', 'out'].forEach(side => refreshCameras(side, false));

  window.addEventListener('pagehide', () => {
    if (firebase.auth().currentUser) {
      firebase.auth().signOut().catch(() => {});
    }
  });
})();