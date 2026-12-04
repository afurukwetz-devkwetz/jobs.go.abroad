const express = require('express');
const router = express.Router();
const Applicant = require('../models/Applicant');
const Otp = require('../models/Otp');
const { sendOtpEmail } = require('../middleware/emailService');

// POST /api/verify/send-otp
router.post('/send-otp', async (req, res) => {
  try {
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'A valid email address is required' });
    }

    // Check if applicant already exists
    const existing = await Applicant.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(400).json({ error: 'An application with this email already exists.' });
    }

    // Generate 6-digit OTP
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();

    // Upsert OTP in database (save BEFORE sending email)
    await Otp.findOneAndUpdate(
      { email: cleanEmail },
      { otp: otpCode, createdAt: Date.now() },
      { upsert: true, returnDocument: 'after' }
    );

    // Send email via configured provider (awaits delivery, returns true/false, never throws)
    const sent = await sendOtpEmail({ email: cleanEmail, otp: otpCode });
    if (!sent) {
      console.error('❌ [OTP Error]: Email provider failed to deliver OTP to:', cleanEmail);
      return res.status(500).json({ error: 'Could not send verification email. Please check your email address or try again later.' });
    }

    res.json({ success: true, message: 'OTP sent successfully' });
  } catch (err) {
    console.error('❌ [OTP Error]:', err);
    res.status(500).json({ error: 'Failed to send OTP. Please try again later.' });
  }
});


// GET /api/verify/:token
router.get('/:token', async (req, res) => {
  try {
    const { token } = req.params;

    const applicant = await Applicant.findOne({ verificationToken: token });

    if (!applicant) {
      return res.status(400).send(`
        <div style="font-family: sans-serif; text-align: center; margin-top: 50px;">
          <h2 style="color: #ef5350;">Verification Failed</h2>
          <p>Invalid or expired verification token.</p>
          <a href="/" style="color: #1565c0;">Go back to home</a>
        </div>
      `);
    }

    await Applicant.updateOne(
      { _id: applicant._id },
      { $set: { isVerified: true }, $unset: { verificationToken: 1 } }
    );

    res.send(`
      <div style="font-family: sans-serif; text-align: center; margin-top: 50px;">
        <h2 style="color: #4caf50;">Email Verified!</h2>
        <p>Thank you, ${applicant.firstName}. Your email has been successfully verified.</p>
        <p>You can now track your application status using your reference number: <strong>${applicant.refNumber}</strong></p>
        <a href="/" style="display: inline-block; background-color: #1565c0; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; margin-top: 20px;">Go to Website</a>
      </div>
    `);

  } catch (err) {
    console.error('Verification error:', err);
    res.status(500).send('Server error during verification.');
  }
});

module.exports = router;
