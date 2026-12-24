import { useState, useEffect, useRef } from 'react';
import { Routes, Route, NavLink, Navigate } from 'react-router-dom';
import { io } from 'socket.io-client';
import { Terminal, Users, PlayCircle } from 'lucide-react';
import { BACKEND_URL } from './config';
import { unlockAlertAudio, playBigWarningSound, stopBigWarningSound, playUploadSuccessSound, playUploadErrorSound } from './utils/alertSound';
import Dashboard from './components/Dashboard';
import AccountsManager from './components/AccountsManager';
import LiveLogsTerminal from './components/LiveLogsTerminal';
import LiveBrowserFeed from './components/LiveBrowserFeed';
import FileManager from './components/FileManager';
import ReturnOTPs from './components/ReturnOTPs';
import InventoryUpdatesManager from './components/InventoryUpdatesManager';
import SingleCatalogSetup from './components/SingleCatalogSetup';
import Notifications from './components/Notifications';
import ScanPack from './components/ScanPack';
import LoginRegister from './components/LoginRegister';
import UserProfile from './components/UserProfile';
import { FolderUp, KeyRound, Tags, Settings, Menu, X, UserCircle, Bell, Scan, LogOut, Volume2, VolumeX, Siren } from 'lucide-react';

// Connect to backend server on port 3001
const socket = io(BACKEND_URL);

// Monkeypatch fetch globally to inject JWT Authorization header and handle auth errors
const originalFetch = window.fetch;
window.fetch = async (url, options = {}) => {
  const token = localStorage.getItem('token');
  if (token && (typeof url === 'string' && (url.startsWith(BACKEND_URL) || url.startsWith('/api') || url.includes('/api/')))) {
    options.headers = {
      ...options.headers,
      'Authorization': `Bearer ${token}`
    };
  }
  const response = await originalFetch(url, options);

  if (response.status === 401 || response.status === 403) {
    try {
      const clone = response.clone();
      const data = await clone.json();
      if (
        data.error === 'Invalid or expired token' ||
        data.error === 'Unauthorized' ||
        data.error === 'Access denied: No token provided'
      ) {
        window.dispatchEvent(new Event('auth-error'));
      }
    } catch (e) {
      // Ignore parsing error
    }
  }
  return response;
};

function App() {
  const [token, setToken] = useState(localStorage.getItem('token') || '');
  const [user, setUser] = useState(localStorage.getItem('user') ? JSON.parse(localStorage.getItem('user')) : null);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [logs, setLogs] = useState([]);
  const [scripts, setScripts] = useState([]);
  const [fileCount, setFileCount] = useState(0);
  const [accountCount, setAccountCount] = useState(0);
  const [notificationCount, setNotificationCount] = useState(0);
  const [hasNotificationErrors, setHasNotificationErrors] = useState(false);
  const [alarmEnabled, setAlarmEnabled] = useState(() => {
    const saved = localStorage.getItem('meesho_finish_alarm_enabled');
    return saved === null ? true : saved === 'true';
  });
  const [finishedBanner, setFinishedBanner] = useState(null);
  const [isAlarmPlaying, setIsAlarmPlaying] = useState(false);
  const alarmEnabledRef = useRef(alarmEnabled);
  const scriptsRef = useRef(scripts);
  const seenNotifIdsRef = useRef(new Set());
  useEffect(() => {
    scriptsRef.current = scripts;
  }, [scripts]);
  useEffect(() => {
    alarmEnabledRef.current = alarmEnabled;
    localStorage.setItem('meesho_finish_alarm_enabled', String(alarmEnabled));
  }, [alarmEnabled]);

  useEffect(() => {
    const handleUnlock = () => unlockAlertAudio();
    window.addEventListener('pointerdown', handleUnlock, { passive: true });
    window.addEventListener('keydown', handleUnlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', handleUnlock);
      window.removeEventListener('keydown', handleUnlock);
    };
  }, []);

  const handleLoginSuccess = (newToken, newUser) => {
    localStorage.setItem('token', newToken);
    localStorage.setItem('user', JSON.stringify(newUser));
    setToken(newToken);
    setUser(newUser);
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setToken('');
    setUser(null);
  };

  useEffect(() => {
    const handleAuthError = () => {
      handleLogout();
    };
    window.addEventListener('auth-error', handleAuthError);
    return () => window.removeEventListener('auth-error', handleAuthError);
  }, []);

  const lastNotifFetchRef = useRef(0);

  const syncNotificationCountsFromLocal = () => {
    try {
      const saved = localStorage.getItem('meesho_notifications');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          setNotificationCount(parsed.length);
          setHasNotificationErrors(parsed.some(n => n.type !== 'success'));
          return;
        }
      }
    } catch (e) { }
    setNotificationCount(0);
    setHasNotificationErrors(false);
  };

  const fetchAndSyncNotifications = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastNotifFetchRef.current < 15000) {
      return;
    }
    lastNotifFetchRef.current = now;
    try {
      const res = await fetch(`${BACKEND_URL}/api/notifications`);
      const data = await res.json();
      if (Array.isArray(data)) {
        const trimmed = data.slice(0, 250);
        try {
          localStorage.setItem('meesho_notifications', JSON.stringify(trimmed));
        } catch (e) { }
        setNotificationCount(data.length);
        setHasNotificationErrors(data.some(n => n.type !== 'success'));
        return;
      }
    } catch (e) { }

    syncNotificationCountsFromLocal();
  };

  const updateNotificationsCount = () => {
    fetchAndSyncNotifications(true);
  };

  useEffect(() => {
    if (!token) return;

    // Fetch initial scripts
    fetch(`${BACKEND_URL}/api/scripts`)
      .then(res => res.json())
      .then(data => setScripts(Array.isArray(data) ? data : []))
      .catch(err => console.error("Error fetching scripts:", err));

    // Fetch initial file count
    fetch(`${BACKEND_URL}/api/files`)
      .then(res => res.json())
      .then(data => setFileCount(Array.isArray(data) ? data.length : 0))
      .catch(err => console.error("Error fetching files:", err));

    updateAccountCount();
    fetchAndSyncNotifications();

    // Re-fetch notifications whenever tab becomes visible or window gains focus
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        fetchAndSyncNotifications();
      }
    };
    const handleFocus = () => {
      fetchAndSyncNotifications();
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Listen for logs
    socket.on('log', (data) => {
      if (data && typeof data.message === 'string') {
        const lines = data.message.split('\n');
        const formattedLogs = lines
          .map(line => line.trimEnd())
          .filter(line => line.trim().length > 0)
          .map(line => ({
            script: data.script,
            type: data.type,
            message: line,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
          }));

        if (formattedLogs.length > 0) {
          setLogs(prev => [...prev, ...formattedLogs].slice(-150)); // keep last 150 logs to avoid memory growth
        }
      }
    });

    // Listen for status changes
    socket.on('processStatus', (data) => {
      const matched = scriptsRef.current.find(s => s.filename === data.script);
      const shouldAlarm = data.status === 'stopped' && data.finishedNaturally && (matched ? matched.isRunning : true);

      setScripts(prev => prev.map(s =>
        s.filename === data.script ? {
          ...s,
          isRunning: data.status === 'running',
          startTime: data.startTime,
          estimatedTime: data.estimatedTime || s.estimatedTime,
          estimatedSeconds: data.estimatedSeconds || s.estimatedSeconds
        } : s
      ));

      if (shouldAlarm) {
        const label = matched?.name || data.script.replace(/^meesho_/, '').replace(/\.js$/, '').replace(/_/g, ' ');
        setFinishedBanner({
          script: label,
          exitCode: data.exitCode,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        });
        if (alarmEnabledRef.current) {
          setIsAlarmPlaying(true);
          playBigWarningSound({
            loop: true,
            onStop: () => setIsAlarmPlaying(false)
          });
        }
      }
    });

    // Listen for real-time notifications
    const handleSocketNotification = (notif) => {
      if (!notif || typeof notif !== 'object') return;
      const isNewNotif = notif.id ? !seenNotifIdsRef.current.has(notif.id) : true;
      if (notif.id) {
        seenNotifIdsRef.current.add(notif.id);
        if (seenNotifIdsRef.current.size > 500) {
          const oldest = seenNotifIdsRef.current.values().next().value;
          seenNotifIdsRef.current.delete(oldest);
        }
      }

      if (isNewNotif && alarmEnabledRef.current) {
        const msg = typeof notif.message === 'string' ? notif.message : '';
        const botName = typeof notif.bot === 'string' ? notif.bot : '';
        const isFileUploadEvent =
          Boolean(notif.file) ||
          botName.includes('catalog_upload') ||
          /\b(upload|uploaded|file)\b/i.test(msg);

        if (isFileUploadEvent) {
          if (notif.type === 'success') {
            playUploadSuccessSound();
          } else {
            playUploadErrorSound();
          }
        }
      }

      try {
        const saved = localStorage.getItem('meesho_notifications');
        const parsed = saved ? JSON.parse(saved) : [];
        const updated = [notif, ...parsed.filter(n => n.id !== notif.id)].slice(0, 250);
        localStorage.setItem('meesho_notifications', JSON.stringify(updated));
        setNotificationCount(updated.length);
        setHasNotificationErrors(updated.some(n => n.type !== 'success'));
      } catch (e) { }
    };

    const handleSocketCleared = () => {
      setNotificationCount(0);
      setHasNotificationErrors(false);
      try {
        localStorage.removeItem('meesho_notifications');
      } catch (e) { }
    };

    const handleSocketDeleted = (data) => {
      try {
        const saved = localStorage.getItem('meesho_notifications');
        const parsed = saved ? JSON.parse(saved) : [];
        const updated = parsed.filter(n => n.id !== data?.id);
        localStorage.setItem('meesho_notifications', JSON.stringify(updated));
        setNotificationCount(updated.length);
        setHasNotificationErrors(updated.some(n => n.type !== 'success'));
      } catch (e) { }
    };

    const handleNotificationsChanged = () => {
      syncNotificationCountsFromLocal();
    };

    const handleAccountsChanged = () => {
      updateAccountCount();
    };

    socket.on('notification', handleSocketNotification);
    socket.on('notifications-cleared', handleSocketCleared);
    socket.on('notification-deleted', handleSocketDeleted);
    socket.on('connect', fetchAndSyncNotifications);

    window.addEventListener('notifications-updated', handleNotificationsChanged);
    window.addEventListener('selected-accounts-updated', handleAccountsChanged);
    window.addEventListener('storage', handleNotificationsChanged);
    window.addEventListener('storage', handleAccountsChanged);

    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      socket.off('log');
      socket.off('processStatus');
      socket.off('notification', handleSocketNotification);
      socket.off('notifications-cleared', handleSocketCleared);
      socket.off('notification-deleted', handleSocketDeleted);
      socket.off('connect', fetchAndSyncNotifications);
      window.removeEventListener('notifications-updated', handleNotificationsChanged);
      window.removeEventListener('selected-accounts-updated', handleAccountsChanged);
      window.removeEventListener('storage', handleNotificationsChanged);
      window.removeEventListener('storage', handleAccountsChanged);
    };
  }, [token]);

  const updateAccountCount = () => {
    fetch(`${BACKEND_URL}/api/accounts`)
      .then(res => res.json())
      .then(async data => {
        let localSelection = null;
        try {
          const raw = localStorage.getItem('selected_accounts');
          if (raw) {
            localSelection = JSON.parse(raw);
          } else {
            const selRes = await fetch(`${BACKEND_URL}/api/local-account-selection`);
            const selJson = await selRes.json();
            if (selJson && selJson.selection && Object.keys(selJson.selection).length > 0) {
              localSelection = selJson.selection;
              localStorage.setItem('selected_accounts', JSON.stringify(localSelection));
            }
          }
        } catch (e) { }

        const count = Array.isArray(data)
          ? data.filter(a => {
            if (!localSelection) return true;
            if (Array.isArray(localSelection)) return localSelection.includes(a.username);
            if (typeof localSelection[a.username] === 'boolean') return localSelection[a.username];
            return true;
          }).length
          : 0;
        setAccountCount(count);
      })
      .catch(err => console.error("Error fetching accounts:", err));
  };

  const triggerScript = async (filename, action = 'start') => {
    unlockAlertAudio();
    try {
      const isStop = action === 'stop';
      const endpoint = isStop ? `/api/stop/${filename}` : `/api/run/${filename}`;
      let bodyData = undefined;

      if (!isStop) {
        if (typeof action === 'object' && action.account) {
          bodyData = JSON.stringify({ account: action.account });
        } else {
          // Read selected accounts from localStorage
          let selectedList = [];
          try {
            let raw = localStorage.getItem('selected_accounts');
            if (!raw) {
              try {
                const selRes = await fetch(`${BACKEND_URL}/api/local-account-selection`);
                const selJson = await selRes.json();
                if (selJson && selJson.selection) {
                  raw = JSON.stringify(selJson.selection);
                  localStorage.setItem('selected_accounts', raw);
                }
              } catch (e) { }
            }

            if (raw) {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) {
                selectedList = parsed.filter(Boolean);
              } else if (parsed && typeof parsed === 'object') {
                selectedList = Object.keys(parsed).filter(k => parsed[k] === true);
              }
            }
          } catch (e) {
            console.error("Error reading selected_accounts from localStorage:", e);
          }

          if (selectedList.length === 0) {
            alert("No accounts selected! Please enable at least one account in Meesho Accounts before running the bot.");
            return;
          }
          bodyData = JSON.stringify({ selectedAccounts: selectedList });
        }
      }

      const res = await fetch(`${BACKEND_URL}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyData || JSON.stringify({})
      });
      const data = await res.json();
      if (data.error) {
        alert(`Error: ${data.error}`);
      }
    } catch (e) {
      console.error(e);
      alert("Failed to connect to backend");
    }
  };

  if (!token) {
    return <LoginRegister onLoginSuccess={handleLoginSuccess} />;
  }

  return (
    <div className="app-container">
      <aside className={`sidebar ${isSidebarOpen ? 'open' : ''}`}>
        <div className="sidebar-header">
          <h1>Meesho Sync Hub</h1>
          <button className="mobile-close-btn" onClick={() => setIsSidebarOpen(false)}>
            <X size={24} />
          </button>
        </div>
        <nav>
          <NavLink
            to="/dashboard"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <PlayCircle size={18} /> Dashboard
          </NavLink>
          <NavLink
            to="/meesho-accounts"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <Users size={18} /> Meesho Account {accountCount > 0 && <span style={{ background: 'rgb(248, 0, 0)', padding: '2px 6px', borderRadius: '4px', fontSize: '0.8rem', position: 'absolute', top: '14px', right: '14px' }}>{accountCount}</span>}
          </NavLink>
          <NavLink
            to="/files"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <FolderUp size={18} /> File Manager {fileCount > 0 && <span style={{ background: 'rgb(248, 0, 0)', padding: '2px 6px', borderRadius: '4px', fontSize: '0.8rem', position: 'absolute', top: '14px', right: '14px' }}>{fileCount}</span>}
          </NavLink>
          <NavLink
            to="/return-otps"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <KeyRound size={18} /> Return OTPs
          </NavLink>
          <NavLink
            to="/inventory-updates"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <Tags size={18} /> Inventory Updates
          </NavLink>
          <NavLink
            to="/single-catalog"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <Settings size={18} /> Single Catalog Setup
          </NavLink>
          <NavLink
            to="/scan-pack"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <Scan size={18} /> Scan & Pack
          </NavLink>
          <NavLink
            to="/notifications"
            className={({ isActive }) => `btn ${isActive ? 'btn-primary' : 'glass-panel'}`}
            onClick={() => setIsSidebarOpen(false)}
          >
            <Bell size={18} /> Notifications {notificationCount > 0 && (
              <span style={{
                background: hasNotificationErrors ? 'var(--danger)' : 'var(--success)',
                padding: '2px 6px',
                borderRadius: '4px',
                fontSize: '0.8rem',
                position: 'absolute',
                top: '14px',
                right: '14px',
                color: 'white'
              }}>
                {notificationCount}
              </span>
            )}
          </NavLink>
        </nav>

        <div style={{ padding: '1rem', fontSize: "12px", color: "#888", marginTop: "auto", textAlign: "center" }}>
          © 2026 BY Pratik Desai.
        </div>
      </aside>

      <div className="main-wrapper">
        <header className="top-header">
          <div className="header-left">
            <button className="mobile-menu-btn" onClick={() => setIsSidebarOpen(true)}>
              <Menu size={24} />
            </button>
            <h2 className="mobile-only-title">Sync Hub</h2>
          </div>
          <div className="header-right" style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            {isAlarmPlaying ? (
              <button
                type="button"
                onClick={() => {
                  stopBigWarningSound();
                  setIsAlarmPlaying(false);
                }}
                className="btn btn-danger"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '0.45rem 0.9rem',
                  fontSize: '0.85rem',
                  fontWeight: '700',
                  boxShadow: '0 0 16px rgba(239, 68, 68, 0.7)'
                }}
                title="Stop looping police siren alarm"
              >
                <Siren size={16} /> STOP ALARM
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  unlockAlertAudio();
                  setIsAlarmPlaying(true);
                  playBigWarningSound({
                    loop: true,
                    onStop: () => setIsAlarmPlaying(false)
                  });
                }}
                className="btn"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '0.4rem 0.75rem',
                  fontSize: '0.8rem',
                  background: 'rgba(245, 158, 11, 0.15)',
                  color: '#fbbf24',
                  border: '1px solid rgba(245, 158, 11, 0.35)'
                }}
                title="Test looping police siren alarm sound"
              >
                <Siren size={15} /> Test Alarm
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (alarmEnabled) {
                  stopBigWarningSound();
                  setIsAlarmPlaying(false);
                }
                setAlarmEnabled(prev => !prev);
              }}
              className="btn"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '0.4rem 0.75rem',
                fontSize: '0.8rem',
                background: alarmEnabled ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: alarmEnabled ? '#34d399' : '#f87171',
                border: `1px solid ${alarmEnabled ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`
              }}
              title={alarmEnabled ? 'Finish alarm sound is ON (click to mute)' : 'Finish alarm sound is MUTED (click to enable)'}
            >
              {alarmEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
              {alarmEnabled ? 'Sound ON' : 'Muted'}
            </button>
            <NavLink to="/profile" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="user-profile">
                <UserCircle size={20} />
                <span className="user-name">{user?.name || 'Admin'}</span>
              </div>
            </NavLink>
            {/* <button className="btn btn-danger" onClick={handleLogout} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '0.4rem 0.8rem', fontSize: '0.85rem' }}>
              <LogOut size={14} /> Logout
            </button> */}
          </div>
        </header>

        {finishedBanner && (
          <div style={{
            margin: '0 1.5rem 1rem 1.5rem',
            padding: '1rem 1.35rem',
            borderRadius: '10px',
            background: 'linear-gradient(90deg, rgba(220, 38, 38, 0.28), rgba(37, 99, 235, 0.28))',
            border: '2px solid rgba(239, 68, 68, 0.85)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '1rem',
            boxShadow: '0 6px 24px rgba(239, 68, 68, 0.35)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', color: '#fee2e2', fontWeight: '700', fontSize: '1rem' }}>
              <Siren size={24} color="#f87171" />
              <span>
                🚨 BOT FINISHED: <strong style={{ color: '#fff', textTransform: 'capitalize' }}>{finishedBanner.script}</strong> completed at {finishedBanner.time}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                stopBigWarningSound();
                setIsAlarmPlaying(false);
                setFinishedBanner(null);
              }}
              className="btn btn-danger"
              style={{ padding: '0.55rem 1.1rem', fontSize: '0.9rem', fontWeight: '700' }}
            >
              Stop Police Alarm & Dismiss
            </button>
          </div>
        )}

        <main className="main-content">
          <Routes>
            <Route path="/" element={<Navigate to="/dashboard" replace />} />

            <Route path="/dashboard" element={
              <>
                <Dashboard scripts={scripts} onTrigger={triggerScript} />
                <LiveBrowserFeed socket={socket} scripts={scripts} logs={logs} />
              </>
            } />

            <Route path="/meesho-accounts" element={
              <AccountsManager scripts={scripts} onTrigger={triggerScript} />
            } />

            <Route path="/accounts" element={<Navigate to="/meesho-accounts" replace />} />

            <Route path="/profile" element={
              <UserProfile onProfileUpdate={handleLoginSuccess} onLogout={handleLogout} />
            } />

            <Route path="/files" element={
              <FileManager onUpdateFileCount={setFileCount} soundEnabled={alarmEnabled} />
            } />

            <Route path="/return-otps" element={
              <ReturnOTPs scripts={scripts} onTrigger={triggerScript} />
            } />

            <Route path="/inventory-updates" element={<Navigate to="/inventory-updates/price" replace />} />
            <Route path="/inventory-updates/:type" element={
              <InventoryUpdatesManager />
            } />

            <Route path="/single-catalog" element={<Navigate to="/single-catalog/jewellery-set" replace />} />
            <Route path="/single-catalog/:category" element={
              <SingleCatalogSetup socket={socket} />
            } />

            <Route path="/scan-pack" element={
              <ScanPack />
            } />

            <Route path="/notifications" element={
              <Notifications socket={socket} />
            } />
          </Routes>
        </main>
      </div>
    </div>
  );
}

export default App;
