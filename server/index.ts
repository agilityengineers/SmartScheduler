import './loadEnv'; // Load environment variables first
import type { Server } from "http";
import express, { type Request, Response, NextFunction } from "express";
import session from "express-session";
import pgSession from "connect-pg-simple";
import helmet from "helmet";
import compression from "compression";
import cors from "cors";
import { suppressVerboseLogging } from "./utils/logger";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { checkDatabaseConnection } from "./db";
import { initializeDatabase } from "./initDB";
import { pool } from "./db";
import emailTemplateManager from "./utils/emailTemplateManager";
import { reminderService } from "./utils/reminderService";
import { calendarSyncService } from "./utils/calendarSyncService";
import { workflowExecutionService } from "./utils/workflowExecutionService";
import { domainMiddleware } from "./middleware/domainMiddleware";
import { getAllPlatformOrigins } from "./utils/domainConfig";
import { createClerkMiddleware, apiAuthGuard, isClerkConfigured, clerkCspSources } from "./auth/clerkAuth";

// Suppress verbose console.log in production
suppressVerboseLogging();

const app = express();

// Handle to the running HTTP server, used for graceful shutdown below.
let httpServer: Server | undefined;

// Enable trust proxy for Replit's proxy/load balancer
// Set to 1 to trust only the first proxy hop (Replit's infrastructure)
// This prevents IP spoofing while enabling proper client IP detection
app.set('trust proxy', 1);

// Security headers middleware
const isDev = process.env.NODE_ENV !== 'production';
const clerkCsp = clerkCspSources();
app.use(helmet({
  contentSecurityPolicy: isDev ? false : {
    directives: {
      defaultSrc: ["'self'"],
      // Clerk sources come from the publishable key (dev or prod instance).
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", ...clerkCsp.scriptSrc],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", ...clerkCsp.connectSrc],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'self'", ...clerkCsp.frameSrc],
      workerSrc: clerkCsp.workerSrc,
      frameAncestors: ["'self'", "chrome-extension:"],
    },
  },
  crossOriginEmbedderPolicy: false,
  frameguard: isDev ? false : { action: 'sameorigin' },
}));

/**
 * Public booking pages are MEANT to be embedded on customers' sites — that is
 * what `/api/booking/:id/embed` generates snippets for, and what
 * `client/public/embed.js` builds an iframe for.
 *
 * But the app-wide policy above sets `frame-ancestors 'self'` plus
 * `X-Frame-Options: SAMEORIGIN`, so a browser blocks that iframe on any other
 * origin: the embed silently renders nothing. It was never caught because CSP
 * is disabled under `npm run dev` (see the CSP section in CLAUDE.md) — the
 * feature works locally and fails only once deployed.
 *
 * So we relax framing for the public booking routes ONLY. Everything else —
 * dashboards, settings, admin — keeps the strict same-origin policy, because
 * those are the pages where clickjacking would actually be worth doing.
 */
const EMBEDDABLE_BOOKING_PATH = /(^|\/)booking(\/|$)/;

export function isEmbeddableBookingPath(path: string): boolean {
  // Matches /booking, /booking/:slug, /:userPath/booking/:slug,
  // /team/:teamSlug/booking/:slug and /:orgSlug/:teamSlug/booking/:slug.
  // Does NOT match /bookings (the authenticated management page).
  return EMBEDDABLE_BOOKING_PATH.test(path);
}

app.use((req, res, next) => {
  if (!isEmbeddableBookingPath(req.path)) return next();
  // X-Frame-Options has no "any origin" value — the only way to allow framing
  // is to not send the header at all and let frame-ancestors govern.
  res.removeHeader('X-Frame-Options');
  const csp = res.getHeader('Content-Security-Policy');
  if (typeof csp === 'string') {
    res.setHeader(
      'Content-Security-Policy',
      csp.replace(/frame-ancestors[^;]*/i, 'frame-ancestors *'),
    );
  }
  next();
});

// Gzip responses (SPA bundle and API JSON) to cut bandwidth and latency.
app.use(compression());

// CORS configuration - use domain config for platform origins
const platformOrigins = getAllPlatformOrigins();
const productionOrigins = [
  ...platformOrigins,
  // Add www versions
  ...platformOrigins.map(origin => origin.replace('https://', 'https://www.')),
  // Development origins
  'http://localhost:5000',
  'http://localhost:5001',
  'http://127.0.0.1:5000',
];

// Add Replit domain if available
if (process.env.REPL_SLUG && process.env.REPL_OWNER) {
  productionOrigins.push(`https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.replit.app`);
}

const allowedOrigins = process.env.NODE_ENV === 'production'
  ? productionOrigins
  : [
      'http://localhost:5000', 'http://localhost:5001', 'http://127.0.0.1:5000',
      ...platformOrigins,
      ...platformOrigins.map(origin => origin.replace('https://', 'https://www.')),
    ];

console.warn('🌐 CORS Configuration:');
console.warn('- Allowed origins:', allowedOrigins);

// Whether the given Origin may make credentialed requests. Shared by the CORS
// middleware and the CSRF origin check below.
function isAllowedOrigin(origin: string | undefined): boolean {
  // No Origin header: server-to-server (webhooks), curl, native apps.
  if (!origin) return true;
  // Explicit allowlist (platform + configured + specific Replit app domain).
  if (allowedOrigins.indexOf(origin) !== -1) return true;
  // Chrome extension origins.
  if (/^chrome-extension:\/\/[a-z]{32}$/.test(origin)) return true;
  // Broad Replit preview domains are trusted only OUTSIDE production; in
  // production any *.replit.app could otherwise make credentialed requests.
  if (
    process.env.NODE_ENV !== 'production' &&
    (origin.endsWith('.replit.dev') || origin.endsWith('.replit.app'))
  ) {
    return true;
  }
  return false;
}

app.use(cors({
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) return callback(null, true);
    console.warn(`⚠️ CORS blocked request from origin: ${origin}`);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(express.json({
  limit: '5mb',
  verify: (req: any, res, buf) => {
    // Preserve the raw request body for endpoints that verify HMAC/webhook
    // signatures over the exact bytes: the Smart-Scheduler webhooks under
    // /api/webhooks/* and the Stripe webhook at /api/stripe/webhook.
    // stripe.webhooks.constructEvent() requires the raw payload, not the
    // parsed object, or signature verification always fails.
    if (
      req.originalUrl?.startsWith('/api/webhooks/') ||
      req.originalUrl?.startsWith('/api/stripe/webhook')
    ) {
      req.rawBody = buf.toString('utf8');
    }
  }
}));
app.use(express.urlencoded({ extended: false, limit: '5mb' }));

// Configure session store
const PgStore = pgSession(session);
const usePostgres = process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production';

// Configure session middleware
const isProduction = process.env.NODE_ENV === 'production';

// Require SESSION_SECRET in production
if (isProduction && !process.env.SESSION_SECRET) {
  console.error('❌ FATAL: SESSION_SECRET environment variable is required in production');
  console.error('   Set SESSION_SECRET to a secure random value (at least 32 characters)');
  process.exit(1);
}

// Require DATABASE_URL in production. Production always uses PostgreSQL storage;
// booting without a database URL would otherwise appear healthy and then fail
// every request at query time.
if (isProduction && !process.env.DATABASE_URL) {
  console.error('❌ FATAL: DATABASE_URL environment variable is required in production');
  process.exit(1);
}

const sessionSecret = process.env.SESSION_SECRET || 'smart-scheduler-dev-secret';

// Log session configuration details (without revealing secret status in production)
console.log('📋 Session Configuration:');
console.log(`- Storage: ${usePostgres ? 'PostgreSQL' : 'Memory (not persistent)'}`);
console.log(`- Secure cookies: ${isProduction ? 'Yes (requires HTTPS)' : 'No (development mode)'}`);
if (!isProduction) {
  console.log(`- Using custom secret: ${process.env.SESSION_SECRET ? 'Yes' : 'No (development default)'}`);
}

app.use(session({
  store: usePostgres ? new PgStore({
    pool,
    tableName: 'session', // Optional. Default is "session"
    createTableIfMissing: true
  }) : undefined, // Use memory store for development
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production', // Secure in production (HTTPS only), false in development
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    httpOnly: true,
    sameSite: 'lax'
  }
}));

// CSRF mitigation for cookie/session auth: reject state-changing requests that
// carry a cross-site Origin. A request is allowed when it has no Origin header
// (server-to-server webhooks, native apps, curl), when the Origin's host matches
// the host the request was sent to (same-origin — covers custom booking domains
// automatically), or when the Origin is on the explicit allowlist (e.g. Chrome
// extension). Combined with sameSite=lax cookies this blocks CSRF without
// requiring the client to send a token.
const CSRF_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use((req, res, next) => {
  if (CSRF_SAFE_METHODS.has(req.method)) return next();
  const origin = req.headers.origin as string | undefined;
  if (!origin) return next();
  try {
    if (new URL(origin).host === req.headers.host) return next();
  } catch {
    // Malformed Origin: fall through to the allowlist check.
  }
  if (isAllowedOrigin(origin)) return next();
  console.warn(`⚠️ CSRF: blocked ${req.method} ${req.path} from origin: ${origin}`);
  return res.status(403).json({ message: 'Cross-origin request blocked' });
});

// Authentication (Clerk). Clerk's middleware reads the session token on /api
// requests only; apiAuthGuard then requires a signed-in user on every /api route
// that is not explicitly public (PUBLIC_API_PREFIXES in server/auth/clerkAuth.ts).
if (isProduction && !isClerkConfigured()) {
  console.error('❌ FATAL: CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY are required in production');
  process.exit(1);
}
app.use('/api', createClerkMiddleware(allowedOrigins));
app.use(apiAuthGuard);

// Domain detection middleware - tracks which domain the user entered through
// Must be after session middleware since it stores entryDomain in session
app.use(domainMiddleware);

// Check for database connectivity
const useDatabase = process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production';
async function initializeStorage() {
  if (!useDatabase) {
    console.log('📊 Using in-memory storage (database disabled)');
    return;
  }
  if (!(await checkDatabaseConnection())) {
    throw new Error('Cannot start server: PostgreSQL is unavailable');
  }
  await initializeDatabase();
  reminderService.startPoller();
  workflowExecutionService.startPoller();
  calendarSyncService.startPoller();
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  // Log request metadata only. Response bodies are deliberately NOT captured or
  // logged: they routinely contain tokens/PII and previously leaked into logs
  // whenever verbose logging was enabled.
  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });

  next();
});

(async () => {
  // Do not accept requests until required storage is ready.
  await initializeStorage();
  // Initialize email templates
  try {
    await emailTemplateManager.initializeTemplates();
    console.log('✅ Email templates initialized successfully');
  } catch (err) {
    console.error('❌ Failed to initialize email templates:', err);
  }
  
  const server = await registerRoutes(app);

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // Global error handling middleware
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    // Log error details
    console.error(`[ERROR] ${req.method} ${req.path}`);
    console.error(`Status: ${status}, Message: ${message}`);
    if (process.env.NODE_ENV !== 'production') {
      console.error('Stack trace:', err.stack);
    }

    // Send error response
    res.status(status).json({
      error: {
        message,
        status,
        ...(process.env.NODE_ENV !== 'production' && {
          stack: err.stack,
          details: err.details || undefined
        })
      }
    });
  });

  // Handle 404 - Route not found
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: {
        message: 'Route not found',
        status: 404,
        path: req.path
      }
    });
  });

  // ALWAYS serve the app on port 5000
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = 5000;
  
  // Use environment-based host selection
  // - 127.0.0.1 for CI/testing environments (fixes GitHub Actions networking issues)
  // - 0.0.0.0 for Replit and production (required for external access)
  const host = process.env.CI === 'true' || process.env.HOST === 'localhost' 
    ? '127.0.0.1' 
    : '0.0.0.0';
  
  console.log(`🌐 Server binding configuration:`);
  console.log(`- Host: ${host}`);
  console.log(`- Port: ${port}`);
  console.log(`- Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`- CI Mode: ${process.env.CI === 'true' ? 'Yes' : 'No'}`);
  
  // reusePort not supported on Windows, use simple listen for local dev
  const isWindows = process.platform === 'win32';
  const listenOptions = isWindows
    ? { port, host }
    : { port, host, reusePort: true };

  httpServer = server;
  server.listen(listenOptions, () => {
    log(`serving on ${host}:${port}`);
  });
})().catch(error => {
  console.error('❌ Server startup failed:', error);
  process.exit(1);
});

// Global error handlers - catch unhandled errors to prevent crashes

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason: any, promise: Promise<any>) => {
  console.error('🚨 Unhandled Promise Rejection:');
  console.error('Reason:', reason);
  console.error('Promise:', promise);

  // In production, log but don't exit
  if (process.env.NODE_ENV === 'production') {
    console.error('⚠️ Server continuing despite unhandled rejection (production mode)');
  } else {
    console.error('⚠️ Fix this unhandled rejection in development!');
  }
});

// Handle uncaught exceptions
process.on('uncaughtException', (error: Error) => {
  console.error('🚨 Uncaught Exception:');
  console.error('Error:', error.message);
  console.error('Stack:', error.stack);

  // Uncaught exceptions are serious - we should exit
  console.error('❌ Server must restart due to uncaught exception');

  // Give some time for logs to flush
  setTimeout(() => {
    process.exit(1);
  }, 1000);
});

// Graceful shutdown: stop accepting new connections, drain in-flight requests,
// close the database pool, then exit. This matters on autoscale scale-in and
// redeploys, where an abrupt exit drops live requests and leaks DB connections.
let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`⚠️ ${signal} received: shutting down gracefully`);

  // Force-exit if draining takes too long so orchestrators don't hang.
  const forceExit = setTimeout(() => {
    console.error('⚠️ Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  try {
    await new Promise<void>((resolve) => {
      if (!httpServer) return resolve();
      httpServer.close((err) => {
        if (err) console.error('Error closing HTTP server:', err);
        resolve();
      });
    });
    await pool.end();
    console.log('✅ Drained connections and closed database pool');
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    console.error('Error during graceful shutdown:', err);
    clearTimeout(forceExit);
    process.exit(1);
  }
}

process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
