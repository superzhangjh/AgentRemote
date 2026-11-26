#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import compression from 'compression';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    installOpenCodePermissionGateway,
    providerCredentialsService,
    credentialProfilesService,
    providerRuntimeService,
} from '@/modules/providers/index.js';
import { createWebSocketServer, resumeInterruptedChatRuns } from '@/modules/websocket/index.js';

import { getConnectableHost, isWildcardHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import {
    closeScheduledMessageDispatcher,
    initializeScheduledMessageDispatcher,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import { tasksRoutes, workItemsService, initializeTaskMaintenance } from './modules/tasks/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import { initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush } from './modules/notifications/index.js';
import { pairingRoutes } from './modules/pairing/index.js';
import {
    openCodePermissionGateway,
    startOpenCodeBridge,
    stopOpenCodeBridge,
} from './modules/opencode-bridge/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryGemini = providerRuntimeService.getRunner('gemini');
const queryAntigravity = providerRuntimeService.getRunner('antigravity');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const queryKiro = providerRuntimeService.getRunner('kiro');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryGemini,
    queryAntigravity,
    queryCodex,
    queryOpenCode,
    queryKiro,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));
// Gzip/deflate every compressible response so the ~8.5 MB asset bundle and the
// large /api JSON payloads shrink dramatically over slow links such as a phone
// on Tailscale. Server-sent event streams are excluded because compression
// buffers chunks and would stall their incremental delivery.
app.use(compression({
    filter: (req, res) => {
        const contentType = res.getHeader('Content-Type');
        if (typeof contentType === 'string' && contentType.includes('text/event-stream')) {
            return false;
        }
        return compression.filter(req, res);
    },
}));
app.use(express.json({
    limit: '50mb',
    type: (req) => {
        // Skip multipart/form-data requests (for file uploads like images)
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
            return false;
        }
        return contentType.includes('json');
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Optional API key validation (if configured)
// A QR token is a short-lived capability; the phone must claim it before authentication.
app.use('/api/desktop-pairing', pairingRoutes);
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, worktreesRoutes);

// Task / execution-session layering and in-task agent switching (protected)
app.use('/api/tasks', authenticateToken, tasksRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, settingsRoutes);

app.use('/api/system', authenticateToken, systemRoutes);

app.use('/api/notifications', authenticateToken, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', browserUseMcpRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, scheduledMessagesRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', agentRoutes);

app.use('/api/voice', authenticateToken, voiceRoutes);

// Serve public files (like api-docs.html). The service worker must always be
// revalidated so a new build can take over, but the icons and logos it lists
// are safe to cache, which avoids needless round-trips over Tailscale.
app.use(express.static(path.join(APP_ROOT, 'public'), {
    setHeaders: (res, filePath) => {
        if (path.basename(filePath) === 'sw.js') {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else {
            res.setHeader('Cache-Control', 'public, max-age=604800');
        }
    },
}));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.cloudcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // An unmatched API route is a 404, never the SPA. Serving index.html here
    // makes a client fail parsing HTML as JSON ("Unexpected token '<'") instead
    // of seeing which route was missing.
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({
            success: false,
            error: {
                code: 'NOT_FOUND',
                message: `No API route for ${req.method} ${req.path}`,
            },
        });
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');

/**
 * The address the listener actually bound.
 *
 * `HOST` is what was asked for — the console pins it to a specific LAN address
 * so the service is reachable from the phone. That address can be missing at
 * boot (the interface is not up yet) or after a network change, and binding to
 * it then fails with EADDRNOTAVAIL. Under launchd `KeepAlive` the failure is
 * not a one-off: the process restarts, fails again, and the crash loop keeps
 * the phone without a server while the console still reports "running".
 *
 * Falling back to the wildcard address keeps the service reachable on every
 * current interface instead. The marker below records what actually bound, so
 * the watchdog probes an address that exists.
 *
 * A wildcard request listens on the IPv6 wildcard instead of `0.0.0.0`, because
 * with `ipv6Only: false` one socket answers both stacks. Binding IPv4 only
 * leaves the node's IPv6 address black-holed, and Android resolves the tailnet
 * name to AAAA first, so the phone waits on a connection nothing answers even
 * though IPv4 would work.
 */
const WILDCARD_LISTEN_HOST = '::';
let boundHost = isWildcardHost(HOST) ? WILDCARD_LISTEN_HOST : HOST;

/**
 * `listen` options for the current `boundHost`.
 *
 * `ipv6Only` is only meaningful for the IPv6 wildcard, so it is omitted for
 * every explicit interface address the console may pin.
 */
function listenOptions(): { port: number; host: string; ipv6Only?: boolean } {
    if (boundHost === WILDCARD_LISTEN_HOST) {
        return { port: SERVER_PORT, host: boundHost, ipv6Only: false };
    }
    return { port: SERVER_PORT, host: boundHost };
}

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    // Records the address the listener actually bound, which can differ from
    // the requested one after a fallback.
    const marker = {
        pid: process.pid,
        host: boundHost,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${getConnectableHost(boundHost)}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // Apply server-stored provider API keys before any runtime spawns a
        // child, so Claude/Codex/OpenCode can run headless without a desktop
        // login when a key is configured.
        providerCredentialsService.applyToEnvironment();

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        const startRuntimeServices = async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('CloudCLI Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + getConnectableHost(boundHost) + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // Give the OpenCode runtime the bridge's approval gateway before
            // the bridge starts so approvals can be answered from any client.
            installOpenCodePermissionGateway(openCodePermissionGateway);
            // Restore private API-key servers before approvals and interrupted turns reconnect.
            await credentialProfilesService.restoreRuntimes();
            // Mirror activity from an externally-managed OpenCode server so the
            // phone shows running state and approval/question notifications.
            await startOpenCodeBridge();
            // Re-dispatch the turns a restart killed mid-flight. Registered
            // synchronously, so it must run before the scheduled-message poll
            // below can claim the same session.
            resumeInterruptedChatRuns(providerRuntimeService);
            // Reconcile native successes before marking uncertain workers
            // interrupted; recovery never replays delegated model turns.
            const interruptedWorkItems = await workItemsService.recoverOnStartup();
            if (interruptedWorkItems > 0) {
                console.log(`[Tasks] Marked ${interruptedWorkItems} interrupted work item(s) for review`);
            }
            initializeTaskMaintenance();
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService);

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        };

        // A bind failure is a configured-address problem, not a code bug:
        // retry on the wildcard address before giving up, so a network change
        // does not turn into a restart loop that takes the phone offline.
        server.on('error', (error: NodeJS.ErrnoException) => {
            const code = getErrorCode(error);
            if ((code === 'EADDRNOTAVAIL' || code === 'EADDRINUSE') && boundHost !== '0.0.0.0') {
                console.error(`[ERROR] Could not listen on ${boundHost}:${SERVER_PORT} (${code}).`);
                console.error('[ERROR] That address is not available on this machine right now; retrying on 0.0.0.0 so the service stays reachable.');
                boundHost = '0.0.0.0';
                server.listen(listenOptions(), () => {
                    void startRuntimeServices();
                });
                return;
            }

            console.error('[ERROR] CloudCLI server failed to listen:', getErrorMessage(error));
            if (code === 'EADDRINUSE' || code === 'EADDRNOTAVAIL') {
                // A second failure on the wildcard address: exit instead of
                // sitting alive without a socket, so the supervisor restarts
                // the process into a clean slate.
                process.exit(1);
            }
            process.exitCode = 1;
        });

        server.listen(listenOptions(), () => {
            void startRuntimeServices();
        });

        await closeSessionsWatcher();
        stopOpenCodeBridge();
        closeScheduledMessageDispatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            credentialProfilesService.stopRuntimes();
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
