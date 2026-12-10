const Module = require('module');
const originalRequire = Module.prototype.require;

let isShuttingDown = false;
let currentBrowser = null;

function handleShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[ScreencastHelper] Received ${signal}. Terminating bot process immediately...`);
    if (currentBrowser) {
        try {
            currentBrowser.close().catch(() => {});
        } catch (e) {}
    }
    setTimeout(() => process.exit(0), 100);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

// Intercept require('playwright') to inject headed/headless settings and screencast streaming
Module.prototype.require = function (id) {
    if (id === 'playwright') {
        const playwright = originalRequire.apply(this, arguments);
        wrapPlaywright(playwright.chromium);
        return playwright;
    }
    return originalRequire.apply(this, arguments);
};

function wrapPlaywright(chromiumLauncher) {
    if (chromiumLauncher && !chromiumLauncher._isWrapped) {
        chromiumLauncher._isWrapped = true;
        const originalLaunch = chromiumLauncher.launch;
        
        chromiumLauncher.launch = async function (options = {}) {
            const fs = require('fs');
            // Ensure Xvfb virtual display is running and ready on Linux
            let hasLinuxDisplay = false;
            if (process.platform === 'linux') {
                try {
                    const { execSync, spawn } = require('child_process');
                    execSync('which Xvfb', { stdio: 'ignore' });
                    if (!fs.existsSync('/tmp/.X11-unix/X99')) {
                        try { fs.unlinkSync('/tmp/.X99-lock'); } catch (e) {}
                        const xvfb = spawn('Xvfb', [':99', '-screen', '0', '1920x1080x24', '-ac', '-nolisten', 'tcp'], {
                            detached: true,
                            stdio: 'ignore'
                        });
                        xvfb.unref();
                        // Wait up to 2s for Xvfb socket to be ready
                        for (let i = 0; i < 20; i++) {
                            if (fs.existsSync('/tmp/.X11-unix/X99')) break;
                            await new Promise(r => setTimeout(r, 100));
                        }
                    }
                    if (fs.existsSync('/tmp/.X11-unix/X99')) {
                        process.env.DISPLAY = ':99';
                        hasLinuxDisplay = true;
                        console.log('[ScreencastHelper] Using Xvfb virtual display on DISPLAY=:99');
                    }
                } catch (e) {
                    console.warn('[ScreencastHelper] Xvfb not available, falling back to headless:', e.message);
                }
            }

            // Always run headless silently so no extra Chrome window/taskbar icon opens for the user;
            // live browser visuals stream exclusively into the website's Live Browser Feed via CDP.
            const forceHeaded = process.env.HEADLESS === 'false' && (process.platform !== 'linux' || hasLinuxDisplay);
            options.headless = !forceHeaded;
            
            if (!options.args) {
                options.args = [];
            }
            
            // Essential container flags for Linux / Docker / Render & bot stealth
            const essentialArgs = [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-blink-features=AutomationControlled',
                '--disable-infobars',
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding',
                '--lang=en-US,en'
            ];
            if (options.headless) {
                essentialArgs.push('--headless=new');
            }
            
            for (const arg of essentialArgs) {
                if (!options.args.includes(arg)) {
                    options.args.push(arg);
                }
            }

            // Ensure --enable-automation is always stripped across all bot scripts
            if (!options.ignoreDefaultArgs) {
                options.ignoreDefaultArgs = ['--enable-automation'];
            } else if (Array.isArray(options.ignoreDefaultArgs) && !options.ignoreDefaultArgs.includes('--enable-automation')) {
                options.ignoreDefaultArgs.push('--enable-automation');
            }
            
            if (!options.headless) {
                options.args = options.args.filter(arg => arg !== '--start-maximized');
                if (process.platform === 'linux') {
                    // Inside virtual Xvfb display, keep normal on-screen coordinates
                    options.args.push('--window-position=0,0');
                    options.args.push('--window-size=1920,1080');
                } else {
                    // On desktop OS (Windows/macOS), position window off-screen so it doesn't interrupt the user
                    options.args.push('--window-position=-2000,-2000');
                    options.args.push('--window-size=1280,800');
                }
            }

            // Prefer system Google Chrome on Windows to avoid Playwright-Chromium TLS/UA Akamai mismatches
            if (!options.channel && process.platform === 'win32') {
                const chromePaths = [
                    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
                    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
                ];
                if (chromePaths.some(p => fs.existsSync(p))) {
                    options.channel = 'chrome';
                }
            }

            // Optional proxy support via .env (MEESHO_PROXY_URL) for IP rotation if primary IP is throttled
            if (!options.proxy && process.env.MEESHO_PROXY_URL && process.env.MEESHO_PROXY_URL.trim()) {
                options.proxy = { server: process.env.MEESHO_PROXY_URL.trim() };
            }

            let browser = null;
            try {
                browser = await originalLaunch.call(chromiumLauncher, options);
            } catch (e) {
                // If channel: 'chrome' failed, retry without channel using bundled Chromium
                if (options.channel) {
                    console.warn('[ScreencastHelper] System Chrome launch failed, falling back to bundled Chromium:', e.message);
                    const fallbackOpts = { ...options };
                    delete fallbackOpts.channel;
                    try {
                        browser = await originalLaunch.call(chromiumLauncher, fallbackOpts);
                    } catch (e2) {
                        if (!fallbackOpts.headless) {
                            fallbackOpts.headless = true;
                            browser = await originalLaunch.call(chromiumLauncher, fallbackOpts);
                        } else {
                            throw e2;
                        }
                    }
                } else if (!options.headless) {
                    console.warn('[ScreencastHelper] Headed launch failed, retrying in headless mode:', e.message);
                    options.headless = true;
                    browser = await originalLaunch.call(chromiumLauncher, options);
                } else {
                    throw e;
                }
            }
            currentBrowser = browser;
            
            // Wrap browser context and page creations to inject screencasting
            const originalClose = browser.close;
            browser.close = async function () {
                if (currentBrowser === browser) {
                    currentBrowser = null;
                }
                try {
                    await originalClose.apply(browser, arguments);
                } catch (e) {
                    console.error("Error closing browser:", e.message);
                }
            };

            const originalNewContext = browser.newContext;
            browser.newContext = async function (contextOptions = {}) {
                if (isShuttingDown || !browser.isConnected()) {
                    throw new Error("Target page, context or browser has been closed");
                }
                const sanitizedOptions = { ...contextOptions };
                if (!sanitizedOptions.timezoneId) sanitizedOptions.timezoneId = 'Asia/Kolkata';
                if (!sanitizedOptions.locale) sanitizedOptions.locale = 'en-US';
                // Ensure desktop viewport in headless mode even when scripts pass { viewport: null }
                if (options.headless && !sanitizedOptions.viewport) {
                    sanitizedOptions.viewport = { width: 1366, height: 768 };
                }
                // Match User-Agent Chrome major version dynamically to avoid HeadlessChrome or Sec-CH-UA mismatch
                if (options.headless && !sanitizedOptions.userAgent) {
                    const majorVer = (browser.version() || '143.0.0.0').split('.')[0];
                    sanitizedOptions.userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVer}.0.0.0 Safari/537.36`;
                }

                const context = await originalNewContext.call(browser, sanitizedOptions);

                // Minimal stealth evasion: only mask navigator.webdriver without spoofing legacy plugins/chrome objects
                try {
                    await context.addInitScript(() => {
                        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                    });
                } catch (e) {}

                function installHumanMouseBehavior(page) {
                    try {
                        const sampleLoc = page.locator('body');
                        const proto = Object.getPrototypeOf(sampleLoc);
                        if (proto && !proto._humanClickWrapped) {
                            proto._humanClickWrapped = true;
                            const originalLocClick = proto.click;
                            proto.click = async function (options = {}) {
                                const targetPage = typeof this.page === 'function' ? this.page() : null;
                                if (targetPage && !targetPage.isClosed() && !options?.force && !targetPage._humanMouseBusy) {
                                    const curUrl = targetPage.url() || '';
                                    if (curUrl.includes('meesho.com')) {
                                        targetPage._humanMouseBusy = true;
                                        try {
                                            if (await this.isVisible().catch(() => false)) {
                                                const box = await this.boundingBox().catch(() => null);
                                                if (box && box.width > 2 && box.height > 2) {
                                                    const rx = box.x + box.width * (0.3 + Math.random() * 0.4);
                                                    const ry = box.y + box.height * (0.3 + Math.random() * 0.4);
                                                    const steps = Math.floor(Math.random() * 5) + 5; // 5-9 smooth steps
                                                    await targetPage.mouse.move(rx, ry, { steps }).catch(() => {});
                                                    const hoverMs = Math.floor(Math.random() * 110) + 70; // 70-180ms human hover
                                                    await targetPage.waitForTimeout(hoverMs).catch(() => {});
                                                }
                                            }
                                        } catch (e) {
                                        } finally {
                                            targetPage._humanMouseBusy = false;
                                        }
                                    }
                                }
                                return await originalLocClick.apply(this, arguments);
                            };
                        }
                    } catch (e) {}
                }

                function wrapPageNavigation(page) {
                    installHumanMouseBehavior(page);
                    const originalGoto = page.goto;
                    const originalReload = page.reload;

                    const checkDeniedAfterNav = async (targetUrl) => {
                        try {
                            const deniedCheck = Promise.race([
                                (async () => {
                                    const title = (await page.title().catch(() => '')) || '';
                                    if (title.toLowerCase().includes('access denied')) return true;
                                    return await page.evaluate(() => {
                                        const body = document.body ? document.body.innerText.toLowerCase() : '';
                                        return body.includes('access denied') && (body.includes('edgesuite.net') || body.includes('permission to access'));
                                    }).catch(() => false);
                                })(),
                                new Promise(resolve => setTimeout(() => resolve(false), 3000))
                            ]);
                            const isDenied = await deniedCheck;

                            if (isDenied) {
                                console.error('\n⚠️ [Akamai Access Denied Detected]: Access Denied page encountered.');
                                console.error(`  Blocked URL: ${page.url()}`);
                                // Clear Akamai cookies on context
                                try {
                                    const ctx = page.context();
                                    const allCookies = await ctx.cookies();
                                    const cleanCookies = allCookies.filter(c => {
                                        const name = (c.name || '').toLowerCase();
                                        return !name.startsWith('bm_') && !name.startsWith('_abck') && !name.startsWith('ak_bmsc');
                                    });
                                    await ctx.clearCookies();
                                    if (cleanCookies.length > 0) await ctx.addCookies(cleanCookies);
                                } catch (e) {}

                                if (typeof targetUrl === 'string' && !targetUrl.includes('/growth/cataloging') && !targetUrl.includes('/root/login')) {
                                    console.error('  Auto-recovering: Pausing 25s then returning to official dashboard...\n');
                                    await page.waitForTimeout(25000);
                                    await originalGoto.call(page, 'https://supplier.meesho.com/panel/v3/new/growth/cataloging', { timeout: 25000, waitUntil: 'domcontentloaded' }).catch(() => {});
                                }
                            }
                        } catch (e) {}
                    };

                    page.reload = async function (options) {
                        const res = await originalReload.call(page, options);
                        await checkDeniedAfterNav(page.url());
                        return res;
                    };

                    page.goto = async function (url, options) {
                        if (typeof url === 'string') {
                            // 1. Force HTTPS on all Meesho supplier URLs (plain HTTP triggers Akamai Access Denied)
                            if (url.startsWith('http://supplier.meesho.com')) {
                                url = url.replace('http://supplier.meesho.com', 'https://supplier.meesho.com');
                            }

                            // 2. Protect against redundant /login visits when already logged in
                            if (url.includes('/panel/v3/new/root/login')) {
                                const curUrl = page.url();
                                if (curUrl && curUrl.includes('/panel/v3/new/') && !curUrl.includes('/root/login')) {
                                    console.log('[ScreencastHelper] 🛡️ Intercepted redundant LOGIN_URL visit while authenticated. Redirecting to Dashboard.');
                                    url = 'https://supplier.meesho.com/panel/v3/new/growth/cataloging';
                                }
                            }

                            // 3. Fix invalid /services/.../inventory URLs (Akamai blocks direct /services/ microservice paths with Access Denied)
                            if (url.includes('/panel/v3/new/services/') && url.includes('/inventory')) {
                                console.log('[ScreencastHelper] 🛡️ Corrected microservice URL to official Inventory dashboard.');
                                url = 'https://supplier.meesho.com/panel/v3/new/growth/inventory';
                            }

                            // 4. Avoid full-page reloads between files when already authenticated inside the Meesho SPA!
                            //    Using React Router goBack() or clicking 'Catalog Uploads' stays client-side (0 Akamai edge document hits).
                            if (url === 'https://supplier.meesho.com/panel/v3/new/growth/cataloging') {
                                const curUrl = page.url();
                                if (curUrl && curUrl.includes('/panel/v3/new/') && !curUrl.includes('/root/login')) {
                                    try {
                                        const readyBtn = page.getByRole('button', { name: /Add Catalog in Bulk|Add Single Catalog/i }).first();
                                        if (curUrl.includes('/bulk/add') || curUrl.includes('/single')) {
                                            await page.goBack({ timeout: 3000 }).catch(() => {});
                                            await page.waitForTimeout(800);
                                            if (await readyBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
                                                return null;
                                            }
                                        }
                                        const sidebarCatalog = page.getByText('Catalog Uploads', { exact: false }).first();
                                        if (await sidebarCatalog.isVisible({ timeout: 800 }).catch(() => false)) {
                                            await sidebarCatalog.click({ timeout: 2000 }).catch(() => sidebarCatalog.evaluate(el => el.click()));
                                            await page.waitForTimeout(800);
                                            if (await readyBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
                                                return null;
                                            }
                                        }
                                    } catch (spaErr) {}
                                }
                            }
                        }

                        let res;
                        try {
                            res = await originalGoto.call(page, url, options);
                        } catch (err) {
                            const msg = (err && err.message) ? err.message : String(err);
                            if (msg.includes('net::ERR_ABORTED') && !page.isClosed()) {
                                await page.waitForTimeout(1500).catch(() => {});
                                await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
                                const settledUrl = page.url();
                                // If an immediate client/server redirect completed onto Meesho panel, accept it
                                if (settledUrl && settledUrl.includes('supplier.meesho.com/panel/v3/new/')) {
                                    res = null;
                                } else {
                                    // Retry once cleanly after clearing in-flight navigation
                                    res = await originalGoto.call(page, url, options);
                                }
                            } else {
                                throw err;
                            }
                        }

                        await checkDeniedAfterNav(url);

                        return res;
                    };
                }

                const originalNewPage = context.newPage;
                context.newPage = async function () {
                    if (isShuttingDown || !browser.isConnected()) {
                        throw new Error("Target page, context or browser has been closed");
                    }
                    const page = await originalNewPage.apply(context, arguments);
                    wrapPageNavigation(page);
                    setupScreencast(page);
                    return page;
                };
                return context;
            };

            const originalNewPage = browser.newPage;
            browser.newPage = async function () {
                if (isShuttingDown || !browser.isConnected()) {
                    throw new Error("Target page, context or browser has been closed");
                }
                const page = await originalNewPage.apply(browser, arguments);
                setupScreencast(page);
                return page;
            };
            
            return browser;
        };
    }
}

let activePage = null;

async function setupScreencast(page) {
    if (!process.send || !page) return;
    activePage = page;
    if (page._screencastSetup) return;
    page._screencastSetup = true;

    let cdpClient = null;
    let isCapturing = false;
    let lastFrameTime = 0;
    let lastFrameImage = null;
    let fallbackInterval = null;

    const emitFrame = (base64Data, url) => {
        if (!process.send || isShuttingDown) return;
        lastFrameTime = Date.now();
        try {
            const img = base64Data.startsWith('data:') ? base64Data : `data:image/jpeg;base64,${base64Data}`;
            lastFrameImage = img;
            const targetUrl = url || (page.isClosed() ? '' : page.url()) || 'https://supplier.meesho.com/';
            process.send({
                type: 'screencast',
                image: img,
                url: targetUrl
            });
        } catch (e) {}
    };

    const startCDP = async () => {
        if (page.isClosed() || isShuttingDown) return;
        try {
            cdpClient = await page.context().newCDPSession(page);

            // Register listener BEFORE starting screencast so initial frame is never missed
            cdpClient.on('Page.screencastFrame', (frame) => {
                // Immediately ACK frame to Chrome so Chrome never stalls
                if (cdpClient) {
                    cdpClient.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
                }

                if (page.isClosed() || activePage !== page) return;

                // Throttle IPC emissions to ~5.5 FPS (180ms)
                const now = Date.now();
                if (now - lastFrameTime >= 180) {
                    emitFrame(frame.data, page.url());
                }
            });

            cdpClient.on('close', () => { cdpClient = null; });
            cdpClient.on('error', () => { cdpClient = null; });

            await cdpClient.send('Page.startScreencast', {
                format: 'jpeg',
                quality: 45,
                maxWidth: 960,
                maxHeight: 600,
                everyNthFrame: 1 // Capture even single repaints immediately (throttled at 180ms on emit)
            });
        } catch (e) {
            cdpClient = null;
        }
    };

    // Lightweight keepalive & fallback:
    // 1. When CDP is active and has emitted at least once, re-emit lastFrameImage every 2.5s without calling page.screenshot().
    // 2. If CDP failed OR no frame arrived yet after 1200ms, take one quick screenshot so UI never hangs on "Initializing Live Stream...".
    fallbackInterval = setInterval(async () => {
        if (page.isClosed() || isShuttingDown) {
            clearInterval(fallbackInterval);
            return;
        }
        if (activePage !== page) return;

        const timeSinceLastFrame = Date.now() - lastFrameTime;

        if (cdpClient && lastFrameImage) {
            if (timeSinceLastFrame >= 2500) {
                emitFrame(lastFrameImage, page.url());
            }
            return;
        }

        if (!cdpClient && timeSinceLastFrame > 2000) {
            await startCDP().catch(() => {});
        }

        if ((!cdpClient || !lastFrameImage) && timeSinceLastFrame >= 1200 && !isCapturing) {
            isCapturing = true;
            try {
                const screenshotBuffer = await page.screenshot({
                    type: 'jpeg',
                    quality: 40,
                    animations: 'disabled',
                    timeout: 2500
                });
                emitFrame(screenshotBuffer.toString('base64'), page.url());
            } catch (err) {
                if (err.message && (err.message.includes('closed') || err.message.includes('Target closed') || err.message.includes('Browser closed'))) {
                    clearInterval(fallbackInterval);
                }
            } finally {
                isCapturing = false;
            }
        }
    }, 1000);

    // Start CDP screencast cleanly
    await startCDP();

    page.on('close', () => {
        clearInterval(fallbackInterval);
        if (cdpClient) {
            cdpClient.detach().catch(() => {});
            cdpClient = null;
        }
        if (activePage === page) activePage = null;
    });
}
