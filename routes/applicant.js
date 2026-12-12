const express   = require('express');
const router    = express.Router();
const bcrypt    = require('bcryptjs');
const jwt       = require('jsonwebtoken');
const multer    = require('multer');
const Applicant = require('../models/Applicant');
const EmailLog  = require('../models/EmailLog');
const { authLimiter } = require('../middleware/rateLimiter');

/**
 * Verify applicant Bearer JWT and attach req.applicantId.
 */
function requireApplicantAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  try {
    const decoded = jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET);
    if (decoded.role !== 'applicant') {
      return res.status(403).json({ error: 'Access denied.' });
    }
    req.applicantId = decoded.id;
    next();
  } catch {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
}

/**
 * Create a multer instance using Cloudinary if configured, or local uploads/ otherwise.
 */
function createDocUpload() {
  const CLOUDINARY_OK = process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET;
  if (CLOUDINARY_OK) {
    const cloudinary = require('../config/cloudinary');
    const { CloudinaryStorage } = require('multer-storage-cloudinary');
    const storage = new CloudinaryStorage({ cloudinary, params: { folder: 'cosnurses_docs', resource_type: 'auto' } });
    return multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });
  }
  return multer({ dest: 'uploads/', limits: { fileSize: 5 * 1024 * 1024 } });
}

// POST /api/applicant/login
router.post('/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password)
      return res.status(400).json({ error: 'Email and password are required.' });

    const applicant = await Applicant.findOne({ email: email.toLowerCase().trim() });
    if (!applicant)
      return res.status(401).json({ error: 'No application found with this email address.' });

    const match = await bcrypt.compare(password, applicant.password);
    if (!match)
      return res.status(401).json({ error: 'Incorrect password.' });

    if (!process.env.JWT_SECRET)
      return res.status(500).json({ error: 'Server configuration error.' });

    // Update last login without triggering full schema validation
    await Applicant.updateOne({ _id: applicant._id }, { $set: { lastLoginAt: new Date() } });

    const token = jwt.sign(
      { id: applicant._id, email: applicant.email, role: 'applicant' },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({ success: true, token });
  } catch (err) {
    console.error('❌ [Applicant Login]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// GET /api/applicant/me  — returns own profile (JWT required)
router.get('/me', requireApplicantAuth, async (req, res) => {
  try {
    const applicant = await Applicant.findById(req.applicantId).select('-password -verificationToken');
    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    res.json(applicant);
  } catch (err) {
    console.error('❌ [Applicant /me]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// PUT /api/applicant/profile — applicant updates own contact & profile details on the portal
router.put('/profile', requireApplicantAuth, async (req, res) => {
  try {
    const { phone, country, experience, qualification, bio } = req.body;
    const updates = {};
    if (phone !== undefined)         updates.phone = String(phone).trim().slice(0, 40);
    if (country !== undefined)       updates.country = String(country).trim().slice(0, 80);
    if (experience !== undefined)    updates.experience = String(experience).trim().slice(0, 40);
    if (qualification !== undefined) updates.qualification = String(qualification).trim().slice(0, 120);
    if (bio !== undefined)           updates.bio = String(bio).replace(/[<>]/g, '').trim().slice(0, 1000);

    const applicant = await Applicant.findByIdAndUpdate(
      req.applicantId,
      { $set: updates },
      { returnDocument: 'after' }
    ).select('-password -verificationToken');

    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });
    res.json({ success: true, applicant });
  } catch (err) {
    console.error('❌ [Applicant Profile Update]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// POST /api/applicant/update-cv — applicant updates/replaces their main CV from the portal
router.post('/update-cv', requireApplicantAuth, async (req, res) => {
  try {
    const upload = createDocUpload();
    upload.single('file')(req, res, async function(err) {
      if (err) return res.status(400).json({ error: 'File upload error: ' + err.message });
      if (!req.file) return res.status(400).json({ error: 'No CV file provided.' });

      const fileUrl = req.file.path || req.file.filename;
      const applicant = await Applicant.findByIdAndUpdate(
        req.applicantId,
        { $set: { cvFile: fileUrl } },
        { returnDocument: 'after' }
      ).select('-password -verificationToken');

      if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });
      res.json({ success: true, url: fileUrl });
    });
  } catch (err) {
    console.error('❌ [Update CV]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// POST /api/applicant/upload-doc — applicant uploads a requested document
router.post('/upload-doc', requireApplicantAuth, async (req, res) => {
  try {
    const upload = createDocUpload();
    upload.single('file')(req, res, async function(err) {
      if (err) return res.status(400).json({ error: 'File upload error: ' + err.message });
      if (!req.file) return res.status(400).json({ error: 'No file provided.' });

      const { docId } = req.body;
      const fileUrl = req.file.path || req.file.filename;

      const applicant = await Applicant.findById(req.applicantId);
      if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

      const doc = applicant.requestedDocuments.id(docId);
      if (!doc) return res.status(404).json({ error: 'Document request not found.' });

      await Applicant.updateOne(
        { _id: applicant._id, 'requestedDocuments._id': docId },
        { $set: {
          'requestedDocuments.$.uploadedUrl': fileUrl,
          'requestedDocuments.$.status': 'Pending',
          'requestedDocuments.$.adminNote': ''
        }}
      );

      res.json({ success: true, url: fileUrl });
    });
  } catch (err) {
    console.error('❌ [Upload Doc]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// POST /api/applicant/submit-doc — applicant proactively submits a supporting document on the portal
router.post('/submit-doc', requireApplicantAuth, async (req, res) => {
  try {
    const upload = createDocUpload();
    upload.single('file')(req, res, async function(err) {
      if (err) return res.status(400).json({ error: 'File upload error: ' + err.message });
      if (!req.file) return res.status(400).json({ error: 'No file provided.' });

      const label = String(req.body?.label || '').trim().slice(0, 100);
      if (!label) return res.status(400).json({ error: 'Document name/type is required.' });

      const fileUrl = req.file.path || req.file.filename;
      const applicant = await Applicant.findByIdAndUpdate(
        req.applicantId,
        {
          $push: {
            requestedDocuments: {
              label,
              uploadedUrl: fileUrl,
              requestedAt: new Date(),
              status: 'Pending',
              adminNote: ''
            }
          }
        },
        { returnDocument: 'after' }
      );

      if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });
      res.json({ success: true, url: fileUrl, label });
    });
  } catch (err) {
    console.error('❌ [Submit Doc]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// PUT /api/applicant/password — applicant changes their own portal password
router.put('/password', requireApplicantAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required.' });
    }
    if (String(newPassword).length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
    }

    const applicant = await Applicant.findById(req.applicantId);
    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    const match = await bcrypt.compare(String(currentPassword), applicant.password);
    if (!match) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const hashed = await bcrypt.hash(String(newPassword), 10);
    await Applicant.updateOne({ _id: applicant._id }, { $set: { password: hashed } });

    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    console.error('❌ [Applicant Password Update]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// GET /api/applicant/messages — fetch all template/custom notices posted to this applicant's portal
router.get('/messages', requireApplicantAuth, async (req, res) => {
  try {
    const messages = await EmailLog.find({ applicantId: req.applicantId })
      .sort({ createdAt: -1 })
      .lean();
    const unreadCount = messages.filter(m => !m.openedAt).length;
    res.json({ success: true, messages, unreadCount });
  } catch (err) {
    console.error('❌ [Applicant Messages]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// POST /api/applicant/messages/:id/read — mark a portal message as read
router.post('/messages/:id/read', requireApplicantAuth, async (req, res) => {
  try {
    await EmailLog.updateOne(
      { _id: req.params.id, applicantId: req.applicantId, openedAt: null },
      { $set: { openedAt: new Date() } }
    );
    res.json({ success: true });
  } catch (err) {
    console.error('❌ [Mark Message Read]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

module.exports = router;
