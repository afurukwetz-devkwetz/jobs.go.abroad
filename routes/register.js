const express    = require('express');
const router     = express.Router();
const multer     = require('multer');
const path       = require('path');
const fs         = require('fs');
const bcrypt     = require('bcryptjs');
const crypto     = require('crypto');
const Applicant  = require('../models/Applicant');
const Batch      = require('../models/Batch');
const EmailLog   = require('../models/EmailLog');

// ── STORAGE STRATEGY ─────────────────────────────────────────────────────────
const CLOUDINARY_CONFIGURED =
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_CLOUD_NAME !== 'your_cloud_name' &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_KEY !== 'your_api_key' &&
  process.env.CLOUDINARY_API_SECRET &&
  process.env.CLOUDINARY_API_SECRET !== 'your_api_secret';

let upload;

if (CLOUDINARY_CONFIGURED) {
  console.log('☁️  [Storage] Cloudinary configured — CVs will be stored in the cloud.');
  const cloudinary            = require('../config/cloudinary');
  const { CloudinaryStorage } = require('multer-storage-cloudinary');

  const cloudStorage = new CloudinaryStorage({
    cloudinary,
    params: {
      folder:          'cosnurses_cvs',
      resource_type:   'raw', // 'raw' allows any non-image file type. We use 'auto' to allow both docs and images
      allowed_formats: ['pdf', 'doc', 'docx', 'jpg', 'jpeg', 'png'],
    },
  });

  // Switch resource_type to auto so images can be processed natively by Cloudinary
  cloudStorage.params.resource_type = 'auto';

  const ALLOWED_MIMES = [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ];

  upload = multer({
    storage: cloudStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (ALLOWED_MIMES.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only PDF, DOC, and DOCX files are accepted.'));
      }
    },
  });
} else {
  console.warn('⚠️  [Storage] Cloudinary NOT configured — falling back to local disk (/uploads).');
  const uploadDir = path.join(__dirname, '..', 'uploads');
  if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

  const diskStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename:    (_req, file, cb) => {
      const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
      cb(null, unique + path.extname(file.originalname));
    },
  });

  upload = multer({
    storage: diskStorage,
    limits:  { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = ['.pdf', '.doc', '.docx', '.jpg', '.jpeg', '.png'];
      if (allowed.includes(path.extname(file.originalname).toLowerCase())) {
        cb(null, true);
      } else {
        cb(new Error('Only PDF, DOC, DOCX, JPG, and PNG files are allowed.'));
      }
    },
  });
}

// Helper: parse multi-value fields from body (may be string or array)
function parseArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val.map(s => String(s).trim()).filter(Boolean)
                            : [String(val).trim()].filter(Boolean);
}

// ── POST /api/register ────────────────────────────────────────────────────────
router.post('/', (req, res, next) => {
  const uploadTimeout = setTimeout(() => {
    if (!res.headersSent) {
      console.error('❌ [Upload Error]: Request timed out. Cloudinary or network is hanging.');
      res.status(408).json({ error: 'File upload took too long. Please check your Cloudinary settings or try a smaller file.' });
    }
  }, 25000); // 25 second timeout

  upload.single('cvFile')(req, res, function (err) {
    clearTimeout(uploadTimeout);
    if (res.headersSent) return; // already handled by timeout
    if (err) {
      console.error('❌ [Upload Error]:', err.message);
      return res.status(400).json({ error: 'File upload failed: ' + err.message + '. Please check your file or try again later.' });
    }
    next();
  });
}, async (req, res) => {
  try {
    const {
      firstName, lastName, email, phone, dob, gender,
      profession, experience, country, qualification, bio, password,
      destinations, destOther, englishQuals, professionalRegs,
      germanLevel, docsAvailable, qualDeclarations,
    } = req.body;

    // Basic validation
    if (!firstName || !lastName || !email || !password || !profession)
      return res.status(400).json({ error: 'Required fields missing.' });

    if (!req.file) {
      return res.status(400).json({ error: 'CV/Resume file is required.' });
    }

    // Duplicate-email check
    if (await Applicant.findOne({ email: email.toLowerCase() }))
      return res.status(400).json({ error: 'This email is already registered.' });

    // Hash password
    const hashed = await bcrypt.hash(password, 10);

    // Unique reference number
    const refNumber = 'GJB-' + Date.now().toString().slice(-8);

    // Batch assignment
    const batch = await Batch.getOrCreate(profession.toLowerCase());
    await Batch.addMember(batch._id);

    // Resolve CV path/URL
    let cvFile = null;
    if (req.file) {
      cvFile = req.file.path || req.file.filename || null;
    }

    // Save applicant (including nurse qualification assessment data)
    const applicant = new Applicant({
      firstName: firstName.trim(), lastName: lastName.trim(),
      email, phone, dob, gender,
      profession, experience, country, qualification, bio,
      password: hashed, cvFile, refNumber,
      batchId: batch._id, batchCode: batch.batchCode,
      isVerified: true,
      destinations:     parseArray(destinations),
      destOther:        (destOther || '').trim(),
      englishQuals:     parseArray(englishQuals),
      professionalRegs: parseArray(professionalRegs),
      germanLevel:      parseArray(germanLevel),
      docsAvailable:    parseArray(docsAvailable),
      qualDeclarations: parseArray(qualDeclarations),
    });

    await applicant.save();

    // ── POST WELCOME NOTICE DIRECTLY TO CLIENT PORTAL ──────────────────────
    setImmediate(async () => {
      try {
        await EmailLog.create({
          applicantId: applicant._id,
          templateName: 'Welcome & Onboarding Guide',
          subject: `Welcome to Global Job Connect! Reference: ${refNumber}`,
          body: `Hi ${firstName},\n\nYour application has been received and logged in our system.\n\nReference Number: ${refNumber}\nBatch Code: ${batch.batchCode}\n\nYou can track your progress, upload requested documents, and read official notices right here on your Applicant Portal.`,
          sentBy: 'System',
        });
      } catch (e) {
        console.error('❌ [Portal Welcome Notice] failed:', e.message);
      }
    });

    res.status(201).json({
      success:   true,
      refNumber,
      batchCode: batch.batchCode,
      message:   'Registration successful! Save your reference number and log in to your Applicant Portal.',
    });

  } catch (err) {
    console.error('❌ [Register] Unexpected error:', err);
    res.status(500).json({ error: 'Server error. Please try again.', details: err.message });
  }
});

module.exports = router;
