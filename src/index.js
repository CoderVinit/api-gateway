import dotenv from "dotenv";
dotenv.config();

import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { createProxyMiddleware } from "http-proxy-middleware";
import http from "http";
import { Server } from "socket.io";

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

// Allowed origins for CORS
const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:5174",
  "http://localhost:5175",
  process.env.FRONTEND_URL
].filter(Boolean);

// CORS configuration
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    const msg = "The CORS policy for this site does not allow access from the specified Origin.";
    return callback(new Error(msg), false);
  },
  credentials: true,
  optionsSuccessStatus: 200
}));

// IMPORTANT: mount auth proxy BEFORE body parsing so original stream is preserved
app.use('/api/auth', createProxyMiddleware({
  target: process.env.AUTH_SERVICE_URL,
  logLevel: 'debug',
  pathRewrite: (path) => '/api/auth' + path.replace(/^\/api\/auth/, ''),
  changeOrigin: true,
  cookieDomainRewrite: '',
  // Increase timeouts to handle Render free tier cold starts (50-60s)
  timeout: 90000,
  proxyTimeout: 90000,
  onProxyReq: (proxyReq, req) => {
    if (req.headers.cookie) proxyReq.setHeader('cookie', req.headers.cookie);
    if (req.headers.authorization) proxyReq.setHeader('authorization', req.headers.authorization);
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[GW -> AUTH] ${req.method} ${req.originalUrl}`);
    }
  },
  onProxyRes: (proxyRes, req) => {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[GW <- AUTH] ${req.method} ${req.originalUrl} ${proxyRes.statusCode}`);
    }
  },
  onError: (err, req, res) => {
    console.error('Auth Proxy Error:', err.message);
    if (!res.headersSent) res.status(504).json({ success:false, message:'Auth service unavailable', error: process.env.NODE_ENV==='development'?err.message:undefined });
  }
}));

// Now parse bodies for other routes
app.use(express.json());
app.use(cookieParser());

// Logging middleware
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== "production") {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`, {
      origin: req.headers.origin,
      service: req.path.split('/')[2] // Extract service name from path
    });
  }
  next();
});

// Health check
app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    service: "api-gateway",
    message: "API Gateway is running",
    timestamp: new Date().toISOString(),
    services: {
      auth: process.env.AUTH_SERVICE_URL,
      shop: process.env.SHOP_SERVICE_URL,
      order: process.env.ORDER_SERVICE_URL,
      payment: process.env.PAYMENT_SERVICE_URL,
      notification: process.env.NOTIFICATION_SERVICE_URL
    }
  });
});

// Proxy configuration for remaining services (body already parsed acceptable)
const proxyOptions = {
  changeOrigin: true,
  cookieDomainRewrite: "",
  // time waiting for initial connection to target (handle cold starts)
  timeout: 90000,
  // time waiting for target to respond after connection
  proxyTimeout: 90000,
  onProxyReq: (proxyReq, req) => {
    if (req.headers.cookie) proxyReq.setHeader('cookie', req.headers.cookie);
    if (req.headers.authorization) proxyReq.setHeader('authorization', req.headers.authorization);
    // Re-send parsed JSON body (express.json() consumed original stream)
    if (req.body && Object.keys(req.body).length) {
      const bodyData = JSON.stringify(req.body);
      proxyReq.setHeader('Content-Type', 'application/json');
      proxyReq.setHeader('Content-Length', Buffer.byteLength(bodyData));
      proxyReq.write(bodyData);
      try { proxyReq.end(); } catch (e) { console.error('proxyReq end error', e.message); }
    }
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[GW -> ${proxyReq.getHeader('host')}] ${req.method} ${req.originalUrl}`);
    }
  },
  onProxyRes: (proxyRes, req) => {
    const setCookie = proxyRes.headers['set-cookie'];
    if (setCookie) proxyRes.headers['set-cookie'] = setCookie;
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[GW <- ${req.method} ${req.originalUrl}] ${proxyRes.statusCode}`);
    }
  },
  onError: (err, req, res) => {
    console.error('Proxy Error:', err.message);
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        message: 'Upstream service timeout or unavailable',
        error: process.env.NODE_ENV === 'development' ? err.message : undefined
      });
    }
  }
};

// Route to remaining services

app.use('/api/shops', createProxyMiddleware({
  target: process.env.SHOP_SERVICE_URL,
  pathRewrite: { '^/api/shops': '/api/shops' },
  ...proxyOptions
}));

app.use('/api/items', createProxyMiddleware({
  target: process.env.SHOP_SERVICE_URL,
  pathRewrite: { '^/api/items': '/api/items' },
  ...proxyOptions
}));

app.use('/api/orders', createProxyMiddleware({
  target: process.env.ORDER_SERVICE_URL,
  ...proxyOptions
}));

app.use('/api/razorpay', createProxyMiddleware({
  target: process.env.PAYMENT_SERVICE_URL,
  ...proxyOptions
}));

app.use('/api/notifications', createProxyMiddleware({
  target: process.env.NOTIFICATION_SERVICE_URL,
  ...proxyOptions
}));

// Socket.IO setup (proxy to order service for real-time updates)
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
  transports: ["websocket", "polling"],
});

io.on("connection", (socket) => {
  console.log("Socket connected to gateway:", socket.id);
  
  // Forward socket events to order service
  // This is a simplified version - you may want more sophisticated forwarding
  socket.on("order:subscribe", (data) => {
    socket.join(`order:${data}`);
  });
  
  socket.on("order:unsubscribe", (data) => {
    socket.leave(`order:${data}`);
  });
  
  socket.on("disconnect", () => {
    console.log("Socket disconnected from gateway:", socket.id);
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found"
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('Gateway Error:', err);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal server error"
  });
});

// Start server
server.listen(PORT, () => {
  console.log(`🚀 API Gateway running on port ${PORT}`);
  console.log(`📡 Proxying to:`);
  console.log(`   Auth Service: ${process.env.AUTH_SERVICE_URL}`);
  console.log(`   Shop Service: ${process.env.SHOP_SERVICE_URL}`);
  console.log(`   Order Service: ${process.env.ORDER_SERVICE_URL}`);
  console.log(`   Payment Service: ${process.env.PAYMENT_SERVICE_URL}`);
  console.log(`   Notification Service: ${process.env.NOTIFICATION_SERVICE_URL}`);
});

export { io };
