require('dotenv').config();
const express  = require('express');
const mongoose = require('mongoose');
const cors     = require('cors');
const path     = require('path');
const fs       = require('fs');
const helmet   = require('helmet');
const rateLimit = require('express-rate-limit');
const compression = require('compression');

const app = express();

// Ensure uploads folder exists
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

// Request logging for debugging on Render
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} | ${req.method} ${req.url}`);
  next();
});

// Trust proxy is required for rate limiters behind Render/Cloudflare
app.set('trust proxy', 1);

// Middleware
app.use(compression()); // Compress responses for better performance
app.use(helmet({
  contentSecurityPolicy: false // Allow inline scripts/styles for UI simplicity
}));
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Rate Limiting
const { authLimiter } = require('./middleware/rateLimiter');

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // limit each IP to 300 requests per windowMs
  message: { error: 'Too many requests from this IP, please try again later.' }
});

app.use(globalLimiter);

const { getEmailHealth } = require('./middleware/emailService');

// API Routes
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    env: {
      has_mongo: !!process.env.MONGO_URI,
      has_jwt: !!process.env.JWT_SECRET,
      has_admin_email: !!process.env.ADMIN_EMAIL,
      port: process.env.PORT || 3000,
      email: getEmailHealth(),
      cloudinary: !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET)
    }
  });
});

app.use('/api/register',   authLimiter, require('./routes/register'));
app.use('/api/track',      require('./routes/track'));
app.use('/api/admin',      require('./routes/admin'));
app.use('/api/templates',  require('./routes/templates'));
app.use('/api/verify',     require('./routes/verify'));
app.use('/api/applicant',  require('./routes/applicant'));
app.use('/api/support',    require('./routes/support'));

// Public: fetch platform settings (e.g. WhatsApp number)
const Setting = require('./models/Setting');
app.get('/api/settings', async (req, res) => {
  try {
    const settings = await Setting.find();
    const config = {};
    settings.forEach(s => { config[s.key] = s.value; });
    res.json(config);
  } catch {
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// Serve uploaded CVs
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Serve frontend static files robustly from 'public' folder (with caching)
app.use(express.static(path.join(__dirname, 'public')));

// Serve main frontend pages explicitly for cleaner URLs
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/my-application', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'my-application.html'));
});

// 404 handler for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Catch-all: Redirect any other unknown routes to index.html
app.use((req, res) => {
  // Only fallback to index.html for navigation requests
  if (req.method === 'GET' && req.accepts('html') && !req.url.match(/\.(css|js|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$/i)) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  } else {
    // If it's a static file request that missed (like style.css), return a plain 404 text instead of JSON
    // to prevent strict MIME checking errors in the browser console.
    res.status(404).type('text/plain').send('Not found');
  }
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('Unhandled Error:', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

// Connect MongoDB then start server
mongoose.connect(process.env.MONGO_URI)
  .then(() => {
    console.log('✅  MongoDB connected');
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => {
      console.log(`🚀  Server running → http://localhost:${PORT}`);
      console.log(`📋  Batch size     → ${process.env.BATCH_SIZE || 20} applicants per batch`);

      // ⏰ Keep Render free tier awake — self-ping every 10 minutes
      const RENDER_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
      setInterval(() => {
        fetch(`${RENDER_URL}/api/health`)
          .then(() => console.log('🏓  Self-ping: server is awake'))
          .catch(err => console.log('⚠️  Self-ping failed:', err.message));
      }, 10 * 60 * 1000); // every 10 minutes
    });
  })
  .catch(err => {
    console.error('❌  MongoDB connection failed:', err.message);
    process.exit(1);
  });
