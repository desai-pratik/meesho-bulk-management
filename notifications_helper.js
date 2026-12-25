const fs = require('fs');
const path = require('path');

const NOTIFICATIONS_FILE = path.join(__dirname, 'notifications.json');
const MAX_NOTIFICATIONS = 1000;

function normalizeNotification(notif) {
    return {
        id: notif.id || `notif_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        bot: notif.bot || 'Unknown Bot',
        account: notif.account || 'Unknown Account',
        sku: notif.sku || null,
        file: notif.file || null,
        message: notif.message || '',
        screenshot: notif.screenshot || null,
        type: notif.type === 'success' ? 'success' : 'error',
        timestamp: notif.timestamp || new Date().toISOString(),
        read: notif.read === true
    };
}

function getLocalNotifications() {
    try {
        if (fs.existsSync(NOTIFICATIONS_FILE)) {
            const raw = fs.readFileSync(NOTIFICATIONS_FILE, 'utf8');
            if (!raw.trim()) return [];
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                return parsed.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
            }
        }
    } catch (e) {
        console.error("Error reading notifications.json:", e.message);
    }
    return [];
}

function writeLocalNotifications(list) {
    const trimmed = list
        .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
        .slice(0, MAX_NOTIFICATIONS);
    const data = JSON.stringify(trimmed, null, 2);
    const tmpFile = `${NOTIFICATIONS_FILE}.tmp.${process.pid}`;
    try {
        fs.writeFileSync(tmpFile, data, 'utf8');
        fs.renameSync(tmpFile, NOTIFICATIONS_FILE);
        return true;
    } catch (e) {
        try {
            if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        } catch (cleanupErr) { }
        try {
            fs.writeFileSync(NOTIFICATIONS_FILE, data, 'utf8');
            return true;
        } catch (writeErr) {
            console.error("Error writing notifications.json:", writeErr.message);
            return false;
        }
    }
}

function saveLocalNotification(notif) {
    if (!notif || typeof notif !== 'object') return null;
    const doc = normalizeNotification(notif);
    const existing = getLocalNotifications().filter(n => n && n.id !== doc.id);
    existing.unshift(doc);
    writeLocalNotifications(existing);
    return doc;
}

function markLocalNotificationsRead(ids) {
    const existing = getLocalNotifications();
    const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
    const updated = existing.map(n => {
        if (!idSet || idSet.has(n.id)) {
            return { ...n, read: true };
        }
        return n;
    });
    return writeLocalNotifications(updated);
}

function clearLocalNotifications() {
    return writeLocalNotifications([]);
}

function deleteLocalNotification(id) {
    const existing = getLocalNotifications();
    const updated = existing.filter(n => n && n.id !== id);
    return writeLocalNotifications(updated);
}

module.exports = {
    NOTIFICATIONS_FILE,
    getLocalNotifications,
    saveLocalNotification,
    markLocalNotificationsRead,
    clearLocalNotifications,
    deleteLocalNotification
};
