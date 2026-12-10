const fs = require('fs');
const path = require('path');
const { clearDashboard } = require('./nuke_helper');

const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const LOGIN_URL = 'https://supplier.meesho.com/panel/v3/new/root/login';
const DASHBOARD_URL = 'https://supplier.meesho.com/panel/v3/new/growth/cataloging';

/**
 * Checks if the current page returned Akamai WAF "Access Denied" (with strict timeout so it never hangs)
 */
async function isAccessDenied(page) {
    try {
        return await Promise.race([
            (async () => {
                const title = (await page.title().catch(() => '')) || '';
                if (title.toLowerCase().includes('access denied')) return true;

                const isBlocked = await page.evaluate(() => {
                    const h1 = document.querySelector('h1');
                    const h1Text = (h1 ? h1.innerText : '').toLowerCase();
                    if (h1Text.includes('access denied')) return true;

                    const bodyText = (document.body ? document.body.innerText : '').toLowerCase();
                    return bodyText.includes('access denied') && (bodyText.includes('edgesuite.net') || bodyText.includes('permission to access'));
                }).catch(() => false);

                return isBlocked;
            })(),
            new Promise(resolve => setTimeout(() => resolve(false), 4000))
        ]);
    } catch (e) {
        return false;
    }
}

/**
 * Clears poisoned Akamai bot-manager cookies (_abck, bm_sz, ak_bmsc, etc.) while keeping auth session cookies.
 */
async function clearAkamaiCookies(context) {
    if (!context || !context.cookies) return;
    try {
        const allCookies = await context.cookies();
        const cleanCookies = allCookies.filter(c => {
            const name = (c.name || '').toLowerCase();
            return !name.startsWith('bm_') && !name.startsWith('_abck') && !name.startsWith('ak_bmsc');
        });
        await context.clearCookies();
        if (cleanCookies.length > 0) {
            await context.addCookies(cleanCookies);
        }
    } catch (e) {}
}

/**
 * Gets session file path for a username
 */
function getSessionFilePath(username) {
    const safeUser = String(username).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(SESSIONS_DIR, `${safeUser}.json`);
}

/**
 * Loads context options with saved session state if available.
 * Strips stale Akamai sensor cookies (_abck, bm_*, ak_bmsc) so each run gets fresh edge telemetry
 * while preserving Meesho login session cookies (connect.sid, s_id, browser_uid, etc.).
 */
function getContextOptionsWithSession(username, baseOptions = {}) {
    const sessionFile = getSessionFilePath(username);
    const options = {
        viewport: null,
        ...baseOptions
    };

    if (fs.existsSync(sessionFile)) {
        try {
            const stat = fs.statSync(sessionFile);
            // Session valid if less than 7 days old and non-empty
            if (stat.size > 50 && (Date.now() - stat.mtimeMs < 7 * 24 * 3600 * 1000)) {
                const rawState = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
                if (rawState && Array.isArray(rawState.cookies)) {
                    rawState.cookies = rawState.cookies.filter(c => {
                        const name = (c.name || '').toLowerCase();
                        return !name.startsWith('bm_') && !name.startsWith('_abck') && !name.startsWith('ak_bmsc');
                    });
                }
                options.storageState = rawState;
            }
        } catch (e) {}
    }
    return options;
}

/**
 * Navigates to a URL safely, handling net::ERR_ABORTED caused by simultaneous SPA redirects
 * or transient network drops.
 */
async function safeGoto(page, url, options = {}, retries = 3) {
    const gotoOptions = { timeout: 35000, waitUntil: 'domcontentloaded', ...options };
    let lastError = null;

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await page.goto(url, gotoOptions);
        } catch (err) {
            lastError = err;
            const msg = (err && err.message) ? err.message : String(err);

            if (msg.includes('Target page, context or browser has been closed')) {
                throw err;
            }

            if (msg.includes('net::ERR_ABORTED') || msg.includes('ERR_CONNECTION_RESET') || msg.includes('ERR_NETWORK_CHANGED') || msg.includes('Timeout')) {
                // Give any in-flight redirect a moment to settle
                await page.waitForTimeout(1500).catch(() => {});
                await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});

                const settledUrl = page.url();
                // If navigating to login and Meesho already redirected to panel (valid session), treat as success
                if (url.includes('/root/login') && settledUrl.includes('/panel/v3/new/') && !settledUrl.includes('/root/login')) {
                    return null;
                }
                // If already settled on the target path, return cleanly
                if (url.includes('/root/login') && settledUrl.includes('/root/login')) {
                    const hasForm = await page.locator('input[name="emailOrPhone"], input[name="password"]').first().isVisible({ timeout: 2000 }).catch(() => false);
                    if (hasForm) return null;
                }

                if (attempt < retries) {
                    console.log(`  > Navigation to ${url} interrupted (${msg.split('\n')[0]}). Retrying (${attempt}/${retries - 1})...`);
                    await page.waitForTimeout(2000 * attempt).catch(() => {});
                    continue;
                }
            }
            throw err;
        }
    }
    throw lastError;
}

/**
 * Human-like randomized delay with jitter
 */
async function humanDelay(page, minMs = 1200, maxMs = 2600) {
    const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    if (page && !page.isClosed()) {
        await page.waitForTimeout(ms).catch(() => {});
    } else {
        await new Promise(r => setTimeout(r, ms));
    }
    return ms;
}

const COOLDOWN_FILE = path.join(SESSIONS_DIR, '.akamai_cooldown.json');

function recordAkamaiCooldown(cooldownSeconds = 120) {
    try {
        fs.writeFileSync(COOLDOWN_FILE, JSON.stringify({
            blockedAt: Date.now(),
            until: Date.now() + cooldownSeconds * 1000
        }));
    } catch (e) {}
}

function clearAkamaiCooldown() {
    try {
        if (fs.existsSync(COOLDOWN_FILE)) fs.unlinkSync(COOLDOWN_FILE);
    } catch (e) {}
}

async function waitIfAkamaiCooldown(username) {
    try {
        if (!fs.existsSync(COOLDOWN_FILE)) return;
        const data = JSON.parse(fs.readFileSync(COOLDOWN_FILE, 'utf8'));
        const remainingMs = (data.until || 0) - Date.now();
        if (remainingMs > 2000 && remainingMs <= 180000) {
            const waitSec = Math.ceil(remainingMs / 1000);
            console.log(`⏳ [${username}] Active Akamai cooldown detected. Waiting ${waitSec}s like a human before touching Meesho...`);
            await new Promise(r => setTimeout(r, remainingMs));
        }
        clearAkamaiCooldown();
    } catch (e) {}
}

/**
 * Smart human-like handler for Akamai "Access Denied" and Meesho's "We are having trouble" soft-throttle page.
 */
async function handleMeeshoErrorPageSmart(page, context) {
    if (!page || page.isClosed()) return false;
    try {
        // 1. Check hard Akamai Access Denied
        if (await isAccessDenied(page)) {
            console.error(`\n⚠️ [Akamai Rate-Limit Detected Mid-Run]: "Access Denied" encountered.`);
            recordAkamaiCooldown(120);
            await clearAkamaiCookies(context || page.context());
            console.error(`  Pausing 45 seconds before returning cleanly to dashboard...`);
            await page.waitForTimeout(45000);
            await page.goto(DASHBOARD_URL, { timeout: 25000, waitUntil: 'domcontentloaded' }).catch(() => {});
            await humanDelay(page, 2500, 4000);

            if (await isAccessDenied(page)) {
                console.error(`  Still throttled. Waiting an extra 60 seconds...`);
                await clearAkamaiCookies(context || page.context());
                await page.waitForTimeout(60000);
                await page.goto(DASHBOARD_URL, { timeout: 25000, waitUntil: 'domcontentloaded' }).catch(() => {});
                await humanDelay(page, 2500, 4000);
            }

            if (await isAccessDenied(page)) {
                recordAkamaiCooldown(150);
                throw new Error('Akamai IP rate-limit active (Access Denied). Please wait 3-5 minutes or switch Wi-Fi/Mobile Hotspot IP before retrying.');
            }
            clearAkamaiCooldown();
            await clearDashboard(page);
            return true;
        }

        // 2. Check soft-throttle "We are having trouble showing this data"
        const errorText = page.getByText('We are having trouble showing this data', { exact: false }).first();
        if (await errorText.isVisible({ timeout: 900 }).catch(() => false)) {
            console.log("  > Detected 'We are having trouble' error page (soft throttle). Pausing 10-14s like a human...");
            await humanDelay(page, 10000, 14000);

            const retryBtn = page.getByRole('button', { name: /retry/i }).or(page.getByText('Retry', { exact: true })).first();
            if (await retryBtn.isVisible({ timeout: 1200 }).catch(() => false)) {
                console.log("  > Clicking 'Retry' button...");
                await retryBtn.click({ force: true }).catch(() => {});
                await humanDelay(page, 4000, 6000);

                if (!(await errorText.isVisible({ timeout: 1200 }).catch(() => false))) {
                    return true;
                }
            }

            console.log("  > 'We are having trouble' persisted. Waiting 12s then returning cleanly to Dashboard...");
            await humanDelay(page, 11000, 14000);
            await page.goto(DASHBOARD_URL, { timeout: 25000, waitUntil: 'domcontentloaded' }).catch(() => {});
            await humanDelay(page, 3500, 5000);
            await clearDashboard(page);
            return true;
        }
    } catch (e) {
        if (e.message && e.message.includes('Akamai IP rate-limit')) throw e;
    }
    return false;
}

/**
 * Human-like pacing between account batches to stay comfortably below Akamai's rolling IP rate limit.
 */
async function smartBatchPacing(batchIndex, totalBatches, hitAkamai = false) {
    if (batchIndex + 1 >= totalBatches) return;
    if (hitAkamai) {
        console.log("🛑 Akamai rate-limit encountered. Taking a 90s-110s cooldown break before next account...");
        const ms = Math.floor(Math.random() * 20000) + 90000;
        await new Promise(r => setTimeout(r, ms));
        return;
    }

    // Every 4 accounts, take a longer 60-85s human rest so rolling 10-15 min request windows stay clean
    if ((batchIndex + 1) % 4 === 0) {
        const restMs = Math.floor(Math.random() * 25000) + 60000;
        console.log(`☕ Completed ${batchIndex + 1} accounts. Taking a ${(restMs / 1000).toFixed(0)}s human break to prevent Meesho/Akamai rate-limits...`);
        await new Promise(r => setTimeout(r, restMs));
    } else {
        const delayMs = Math.floor(Math.random() * 14000) + 18000; // 18-32 seconds
        console.log(`Batch complete. Waiting ${(delayMs / 1000).toFixed(0)}s (human-like pacing) before next account...`);
        await new Promise(r => setTimeout(r, delayMs));
    }
}

/**
 * Sensitively verifies if existing session is already logged in, or performs login with anti-detection and rate-limit backoff.
 */
async function ensureMeeshoLogin(page, context, username, password) {
    await waitIfAkamaiCooldown(username);
    const sessionFile = getSessionFilePath(username);

    // 1. First test if session is already active (to avoid hitting /login completely!)
    if (fs.existsSync(sessionFile)) {
        console.log(`[${username}] Checking saved session state...`);
        try {
            await safeGoto(page, DASHBOARD_URL, { timeout: 25000, waitUntil: 'domcontentloaded' }, 2);
            await humanDelay(page, 2200, 3400);
            await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});

            if (await isAccessDenied(page)) {
                recordAkamaiCooldown(120);
                console.error(`\n⚠️ [${username}] [Akamai Rate-Limit Detected] "Access Denied" encountered on dashboard check.`);
                console.error(`  Clearing Akamai cookies & pausing 45 seconds for IP cooldown before retrying...`);
                await clearAkamaiCookies(context);
                await page.waitForTimeout(45000);
                await safeGoto(page, DASHBOARD_URL, { timeout: 25000, waitUntil: 'domcontentloaded' }, 2).catch(() => {});
                await humanDelay(page, 2500, 3500);

                if (await isAccessDenied(page)) {
                    console.error(`⚠️ [${username}] Akamai cooldown still active. Waiting an extra 60 seconds before final attempt...`);
                    await clearAkamaiCookies(context);
                    await page.waitForTimeout(60000);
                    await safeGoto(page, DASHBOARD_URL, { timeout: 25000, waitUntil: 'domcontentloaded' }, 2).catch(() => {});
                    await humanDelay(page, 2500, 3500);
                }

                // Do NOT fall through to LOGIN_URL if Akamai is still actively blocking the IP!
                if (await isAccessDenied(page)) {
                    recordAkamaiCooldown(150);
                    throw new Error(`Akamai IP rate-limit active (Access Denied on supplier.meesho.com). Your internet IP was temporarily throttled by Meesho/Akamai — please wait 3-5 minutes or switch Wi-Fi/Mobile Hotspot IP before retrying.`);
                }
            }

            const currentUrl = page.url();
            const onPanel = currentUrl.includes('/panel/v3/new/') && !currentUrl.includes('/root/login');
            
            if (onPanel && !(await isAccessDenied(page))) {
                clearAkamaiCooldown();
                console.log(`[${username}] ✓ Active session verified! Already authenticated on Meesho.`);
                await clearDashboard(page);
                await saveSessionSafely(context, sessionFile);
                console.log(`[${username}] ✓ Ready to process tasks.`);
                return true;
            }
            console.log(`[${username}] Saved session expired or redirected to login. Refreshing credentials...`);
        } catch (e) {
            if (e.message && e.message.includes('Akamai IP rate-limit active')) throw e;
            console.log(`[${username}] Session test encountered: ${e.message}. Proceeding to login...`);
        }
    }

    // 2. Navigate to LOGIN_URL only if not already on /root/login or already authenticated on panel
    const preLoginUrl = page.url();
    if (preLoginUrl.includes('/panel/v3/new/') && !preLoginUrl.includes('/root/login') && !(await isAccessDenied(page))) {
        console.log(`[${username}] ✓ Already authenticated on ${preLoginUrl}`);
        await saveSessionSafely(context, sessionFile);
        await clearDashboard(page);
        return true;
    }

    if (!preLoginUrl.includes('/root/login')) {
        console.log(`[${username}] Navigating to Meesho login...`);
        await safeGoto(page, LOGIN_URL, { timeout: 35000, waitUntil: 'domcontentloaded' }, 3);
        await page.waitForTimeout(1500);
    } else {
        console.log(`[${username}] Already on Meesho login page. Proceeding with credentials...`);
        await page.waitForTimeout(1000);
    }

    // 3. Check for Akamai Access Denied
    if (await isAccessDenied(page)) {
        console.error(`\n⚠️ [${username}] [Akamai Rate-Limit Detected] "Access Denied" encountered on login endpoint.`);
        console.error(`  Clearing stale Akamai sensor cookies & pausing 20 seconds before attempting clean reload...`);
        await clearAkamaiCookies(context);
        await page.waitForTimeout(20000);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        await page.waitForTimeout(2000);

        if (await isAccessDenied(page)) {
            throw new Error(`Akamai rate-limited access (Access Denied). Please wait a couple minutes before retrying to let the block clear.`);
        }
    }

    // Check if already redirected to dashboard
    const initialUrl = page.url();
    if (initialUrl.includes('/panel/v3/new/') && !initialUrl.includes('/root/login')) {
        console.log(`[${username}] ✓ Already authenticated! Redirected directly to ${initialUrl}`);
        if (await saveSessionSafely(context, sessionFile)) {
            console.log(`[${username}] ✓ Session saved to sessions/ for future reuse.`);
        }
        await clearDashboard(page);
        return true;
    }

    // 4. Fill credentials gently (using force: true to bypass floating label pointer intercept)
    const emailInput = page.locator('input[name="emailOrPhone"]')
        .or(page.getByRole('textbox', { name: /email/i }))
        .or(page.locator('input[type="text"]').first());
    await emailInput.first().waitFor({ state: 'visible', timeout: 30000 });

    console.log(`[${username}] Entering login credentials...`);
    const emailEl = emailInput.first();
    await emailEl.click({ force: true }).catch(() => emailEl.focus().catch(() => {}));
    await emailEl.fill(username);
    await page.waitForTimeout(300);

    const passwordInput = page.locator('input[name="password"]')
        .or(page.getByRole('textbox', { name: /password/i }))
        .or(page.locator('input[type="password"]').first());
    await passwordInput.first().waitFor({ state: 'visible', timeout: 15000 });
    const passwordEl = passwordInput.first();
    await passwordEl.click({ force: true }).catch(() => passwordEl.focus().catch(() => {}));
    await passwordEl.fill(password);
    await page.waitForTimeout(400);

    const loginBtn = page.getByRole('button', { name: /log\s*in/i })
        .or(page.locator('button[type="submit"]'))
        .or(page.locator('button:has-text("Log in")')).first();
    await loginBtn.waitFor({ state: 'visible', timeout: 15000 });
    
    try {
        await loginBtn.click({ timeout: 5000 });
    } catch (btnErr) {
        console.log(`  > Standard click on Login button failed, using force click...`);
        await loginBtn.click({ force: true }).catch(() => loginBtn.evaluate(el => el.click()));
    }

    // Also send Enter if still on login after brief delay
    await page.waitForTimeout(1000);
    if (page.url().includes('/root/login')) {
        await page.keyboard.press('Enter').catch(() => {});
    }

    try {
        await page.waitForLoadState('networkidle', { timeout: 10000 });
    } catch (e) {}

    // Wait for URL to leave login
    let loggedIn = false;
    for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(1000);
        const url = page.url();
        if (url.includes('/panel/v3/new/') && !url.includes('/root/login')) {
            loggedIn = true;
            break;
        }

        const errorText = await page.evaluate(() => {
            const el = document.querySelector('.toast-error, [role="alert"], .error-message, .text-error');
            return el ? el.innerText.trim() : null;
        }).catch(() => null);

        if (errorText) {
            console.log(`[${username}] Login notice: "${errorText}"`);
        }
    }

    const finalUrl = page.url();
    if (loggedIn || (finalUrl.includes('/panel/v3/new/') && !finalUrl.includes('/root/login'))) {
        console.log(`[${username}] ✓ Successfully logged in! Current URL: ${finalUrl}`);

        // 5. Save session state for all future bot runs!
        if (await saveSessionSafely(context, sessionFile)) {
            console.log(`[${username}] ✓ Session saved to sessions/ for future reuse (avoids redundant logins).`);
        }

        await clearDashboard(page);
        return true;
    } else {
        throw new Error(`Login did not transition from login page. Current URL: ${finalUrl}`);
    }
}

/**
 * Saves Playwright storageState with a strict 4-second timeout so a stuck cross-origin iframe
 * or ServiceWorker can never hang the bot after login.
 */
async function saveSessionSafely(context, sessionFile) {
    if (!context || !context.storageState) return false;
    try {
        let timer = null;
        const result = await Promise.race([
            context.storageState({ path: sessionFile }).then(() => true).catch(() => false),
            new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 4000); })
        ]);
        if (timer) clearTimeout(timer);
        if (result === true) return true;

        // Fallback: save cookies only with 2s timeout
        if (context.cookies) {
            let cTimer = null;
            const cookies = await Promise.race([
                context.cookies().catch(() => null),
                new Promise(resolve => { cTimer = setTimeout(() => resolve(null), 2000); })
            ]);
            if (cTimer) clearTimeout(cTimer);
            if (Array.isArray(cookies) && cookies.length > 0) {
                fs.writeFileSync(sessionFile, JSON.stringify({ cookies, origins: [] }, null, 2));
                return true;
            }
        }
    } catch (e) {}
    return false;
}

module.exports = {
    LOGIN_URL,
    DASHBOARD_URL,
    SESSIONS_DIR,
    isAccessDenied,
    clearAkamaiCookies,
    humanDelay,
    handleMeeshoErrorPageSmart,
    smartBatchPacing,
    recordAkamaiCooldown,
    clearAkamaiCooldown,
    waitIfAkamaiCooldown,
    getSessionFilePath,
    getContextOptionsWithSession,
    ensureMeeshoLogin
};
