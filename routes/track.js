const express   = require('express');
const router    = express.Router();
const crypto    = require('crypto');
const Applicant = require('../models/Applicant');
const Batch     = require('../models/Batch');
const { requireAdmin } = require('../middleware/auth');
const { sendStatusEmail, sendCustomEmail, sendDocumentRequestEmail, sendStageUpdateEmail } = require('../middleware/emailService');
const { sendWhatsAppMessage } = require('../middleware/whatsappService');
const EmailLog  = require('../models/EmailLog');

const STAGES = [
  { label: 'Application Received',   desc: 'Your application was submitted successfully.' },
  { label: 'Document Verification',  desc: 'Our team is verifying your uploaded documents.' },
  { label: 'Background Check',       desc: 'A standard background screening is in progress.' },
  { label: 'Interview / Assessment', desc: 'You will be contacted to schedule an interview.' },
  { label: 'Final Decision',         desc: 'A placement decision will be communicated to you.' }
];

// POST /api/track  — applicant looks up own status
router.post('/', async (req, res) => {
  try {
    const { ref, email } = req.body;
    if (!ref && !email)
      return res.status(400).json({ error: 'Provide a reference number or email.' });

    const query = ref
      ? { refNumber: ref.trim().toUpperCase() }
      : { email: email.trim().toLowerCase() };

    const applicant = await Applicant.findOne(query).select('-password');
    if (!applicant) return res.json({ found: false });

    // Guard: clamp progressStep to valid STAGES range
    const step = Math.min(Math.max(Number(applicant.progressStep) || 0, 0), STAGES.length - 1);

    res.json({
      found:       true,
      name:        `${applicant.firstName} ${applicant.lastName}`,
      ref:         applicant.refNumber,
      profession:  applicant.profession,
      batchCode:   applicant.batchCode  || 'N/A',
      currentStep: step,
      stageName:   STAGES[step].label,
      stageDesc:   STAGES[step].desc,
      note:        applicant.progressNote || '',
      status:      applicant.status      || 'Pending',
      stages:      STAGES
    });

  } catch (err) {
    console.error('❌ [Track] Error:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

// PUT /api/track/update — admin updates a single applicant's progress
// Body: { refNumber, step (0-4), note, status, adminNote }
router.put('/update', requireAdmin, async (req, res) => {
  try {
    const { refNumber, step, note, status, adminNote } = req.body;

    const applicantDoc = await Applicant.findOne({ refNumber: refNumber.trim().toUpperCase() });
    if (!applicantDoc) return res.status(404).json({ error: 'Applicant not found.' });

    let updateFields = {};
    const finalStep = step !== undefined && step >= 0 && step <= 4 ? step : applicantDoc.progressStep;
    
    if (step !== undefined && step >= 0 && step <= 4) {
        updateFields.progressStep = step;
    }
    if (note     !== undefined) updateFields.progressNote = note;
    if (status) {
        updateFields.status = status;
        // Auto-sync stageStatuses so UI and client dashboard match overall decision
        if (status === 'Approved' || status === 'Rejected') {
           const currentStages = applicantDoc.stageStatuses && applicantDoc.stageStatuses.length === 5 
                ? [...applicantDoc.stageStatuses] 
                : ['Pending', 'Pending', 'Pending', 'Pending', 'Pending'];
           
           currentStages[finalStep] = status;
           // If Approved, approve all previous steps as well
           if (status === 'Approved') {
               for (let i = 0; i < finalStep; i++) {
                   if (currentStages[i] === 'Pending' || currentStages[i] === 'Under Review') {
                       currentStages[i] = 'Approved';
                   }
               }
           }
           updateFields.stageStatuses = currentStages;
        }
    }
    if (adminNote !== undefined) updateFields.adminNote   = adminNote;

    const applicant = await Applicant.findOneAndUpdate(
      { refNumber: refNumber.trim().toUpperCase() },
      updateFields,
      { returnDocument: 'after' }
    );
    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    // Post status update directly to applicant's website portal (EmailLog)
    if (status) {
      const statusMsgMap = {
        Approved: `Congratulations ${applicant.firstName}! Your application (${applicant.refNumber}) has been APPROVED. Check your Application Progress and Documents section for next steps.`,
        Rejected: `Hello ${applicant.firstName}, after careful review, your application (${applicant.refNumber}) was not successful at this time.`,
        Pending:  `Hello ${applicant.firstName}, your application (${applicant.refNumber}) status has been set to Pending.`,
        Review:   `Hello ${applicant.firstName}, your application (${applicant.refNumber}) is currently Under Review by our team.`,
      };
      const portalBody = (statusMsgMap[status] || `Your application (${applicant.refNumber}) status is now ${status}.`)
        + (adminNote ? `\n\nNote from our team: ${adminNote}` : '');
      try {
        await EmailLog.create({
          applicantId: applicant._id,
          templateName: 'Status Update',
          subject: `Application Update: ${status}`,
          body: portalBody,
          sentBy: req.admin?.email || 'Admin',
        });
      } catch (e) {
        console.error('❌ [Portal Status Notice]:', e.message);
      }
    }

    // Send status notification email / WhatsApp (non-blocking)
    if (status && applicant.email) {
      setImmediate(async () => {
        try {
          await sendStatusEmail({
            firstName: applicant.firstName,
            email:     applicant.email,
            refNumber: applicant.refNumber,
            newStatus: status,
            adminNote: adminNote || '',
          });
          console.log(`✅ [Email] Status email (${status}) sent to:`, applicant.email);
        } catch (e) {
          console.error('❌ [Email] Status email failed:', e.message);
        }
        // Send WhatsApp notification if phone available
        if (applicant.phone) {
          const msgMap = {
            Approved: `✅ Hi ${applicant.firstName}, your Global Job Connect application (${applicant.refNumber}) has been *APPROVED*! Our team will contact you shortly with next steps. 🎉`,
            Rejected: `❌ Hi ${applicant.firstName}, we regret to inform you that your application (${applicant.refNumber}) was not successful. We encourage you to reapply in the future.`,
            Pending:  `⏳ Hi ${applicant.firstName}, your application (${applicant.refNumber}) is back in review. We'll update you soon.`,
            Review:   `🔍 Hi ${applicant.firstName}, your application (${applicant.refNumber}) is currently *Under Review* by our team. We'll be in touch shortly.`,
          };
          try {
            await sendWhatsAppMessage({ to: applicant.phone, message: msgMap[status] || msgMap.Pending });
          } catch (e) {
            console.error('❌ [WhatsApp] Failed:', e.message);
          }
        }
      });
    }

    res.json({
      success:   true,
      name:      `${applicant.firstName} ${applicant.lastName}`,
      refNumber: applicant.refNumber,
      step:      applicant.progressStep,
      status:    applicant.status
    });
  } catch (err) {
    console.error('❌ [Track Single Update] Error:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

// PUT /api/track/update-stage — admin updates a specific stage's status
router.put('/update-stage', requireAdmin, async (req, res) => {
  try {
    const { refNumber, stageIndex, newStatus } = req.body;
    if (stageIndex === undefined || !newStatus) {
      return res.status(400).json({ error: 'stageIndex and newStatus are required.' });
    }

    const applicantDoc = await Applicant.findOne({ refNumber: refNumber.trim().toUpperCase() });
    if (!applicantDoc) return res.status(404).json({ error: 'Applicant not found.' });

    let currentStages = applicantDoc.stageStatuses && applicantDoc.stageStatuses.length === 5 
        ? [...applicantDoc.stageStatuses] 
        : ['Pending', 'Pending', 'Pending', 'Pending', 'Pending'];
    
    currentStages[stageIndex] = newStatus;

    const applicant = await Applicant.findOneAndUpdate(
      { refNumber: refNumber.trim().toUpperCase() },
      { $set: { stageStatuses: currentStages } },
      { new: true }
    );

    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    // Post stage update directly to applicant's website portal (EmailLog)
    const stageName = STAGES[stageIndex]?.label || `Stage ${Number(stageIndex) + 1}`;
    try {
      await EmailLog.create({
        applicantId: applicant._id,
        templateName: 'Stage Update',
        subject: `${stageName}: ${newStatus}`,
        body: `Hello ${applicant.firstName},\n\nYour application (${applicant.refNumber}) stage "${stageName}" has been updated to "${newStatus}".`,
        sentBy: req.admin?.email || 'Admin',
      });
    } catch (e) {
      console.error('❌ [Portal Stage Notice]:', e.message);
    }

    // Send email notification for stage update
    if (applicant.email) {
      setImmediate(async () => {
        try {
          const stageName = STAGES[stageIndex]?.label || `Stage ${stageIndex + 1}`;
          await sendStageUpdateEmail({
            firstName: applicant.firstName,
            email: applicant.email,
            refNumber: applicant.refNumber,
            stageName,
            newStatus
          });
        } catch (e) {
          console.error('❌ [Stage Update Email]:', e.message);
        }
      });
    }

    res.json({ success: true, stageStatuses: applicant.stageStatuses });
  } catch (err) {
    console.error('❌ [Update Stage Error]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// PUT /api/track/update-batch — admin bulk-updates all in a batch to a new step
// Body: { batchCode, step, note }
router.put('/update-batch', requireAdmin, async (req, res) => {
  try {
    const { batchCode, step, note } = req.body;
    if (step === undefined || step < 0 || step > 4)
      return res.status(400).json({ error: 'Step must be between 0 and 4.' });

    const result = await Applicant.updateMany(
      { batchCode: batchCode.trim().toUpperCase() },
      { progressStep: step, progressNote: note || '' }
    );

    res.json({
      success:  true,
      batchCode,
      updated:  result.modifiedCount,
      step,
      stageName: STAGES[step].label
    });

  } catch (err) {
    console.error('❌ [Track Batch Update] Error:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

// GET /api/track/applicants — list all applicants (admin dashboard) with read/unread portal message counts
router.get('/applicants', requireAdmin, async (req, res) => {
  try {
    const [applicants, msgStats] = await Promise.all([
      Applicant.find().sort({ createdAt: -1 }).lean(),
      EmailLog.aggregate([
        {
          $group: {
            _id: '$applicantId',
            total: { $sum: 1 },
            read: { $sum: { $cond: [{ $ne: ['$openedAt', null] }, 1, 0] } },
            unread: { $sum: { $cond: [{ $eq: ['$openedAt', null] }, 1, 0] } },
          }
        }
      ])
    ]);

    const statsMap = new Map(msgStats.map(s => [String(s._id), { total: s.total, read: s.read, unread: s.unread }]));
    const enriched = applicants.map(a => ({
      ...a,
      messageStats: statsMap.get(String(a._id)) || { total: 0, read: 0, unread: 0 },
    }));

    res.json(enriched);
  } catch (err) {
    console.error('❌ [Track List Applicants] Error:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

// POST /api/track/send-bulk-email — admin sends bulk email
router.post('/send-bulk-email', requireAdmin, async (req, res) => {
  try {
    const { refNumbers, subject, body, templateId } = req.body;
    if (!refNumbers || !Array.isArray(refNumbers) || refNumbers.length === 0) {
      return res.status(400).json({ error: 'No applicants selected.' });
    }
    if (refNumbers.length > 50) {
      return res.status(400).json({ error: 'Maximum 50 applicants per bulk email.' });
    }

    const applicants = await Applicant.find({ refNumber: { $in: refNumbers } });
    if (!applicants.length) return res.status(404).json({ error: 'Applicants not found.' });

    let sentCount = 0;

    let tplSubject = subject;
    let tplBody = body;
    let tplName = 'Bulk Portal Notice';
    if (templateId) {
      const Template = require('../models/Template');
      const tpl = await Template.findById(templateId);
      if (tpl) {
        tplSubject = tplSubject || tpl.subject;
        tplBody = tplBody || tpl.body;
        tplName = tpl.name || tplName;
      }
    }

    if (!tplSubject || !tplBody) {
      return res.status(400).json({ error: 'Subject and message body are required.' });
    }

    const fillPlaceholders = (text, applicant) => String(text || '')
      .replace(/\[Applicant Name\]/g, applicant.firstName || '')
      .replace(/\[Application ID\]/g, applicant.refNumber || '')
      .replace(/\[Ref Number\]/g, applicant.refNumber || '')
      .replace(/\[Batch Code\]/g, applicant.batchCode || 'Not Assigned')
      .replace(/\[Profession\]/g, applicant.profession || '');

    for (const applicant of applicants) {
      const finalSubject = fillPlaceholders(tplSubject, applicant);
      const finalBody = fillPlaceholders(tplBody, applicant);

      // Deliver directly to applicant's website portal via EmailLog
      await EmailLog.create({
        applicantId: applicant._id,
        templateName: tplName,
        subject: finalSubject,
        body: finalBody,
        sentBy: req.admin?.email || 'Admin'
      });

      sentCount++;
    }

    res.json({ success: true, sentCount, message: `Delivered to ${sentCount} applicant portal(s).` });
  } catch (err) {
    console.error('❌ [Bulk Email] Error:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

// GET /api/track/batches — list all batches (admin dashboard)
router.get('/batches', requireAdmin, async (req, res) => {
  try {
    const batches = await Batch.find().sort({ profession: 1, batchNumber: 1 });
    const result  = await Promise.all(batches.map(async b => {
      const members = await Applicant.find({ batchCode: b.batchCode })
        .select('firstName lastName refNumber progressStep createdAt');
      return { ...b.toObject(), members };
    }));
    res.json(result);
  } catch (err) {
    console.error('❌ [Track List Batches] Error:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});


// POST /api/track/send-email — admin posts a template/custom notice directly to applicant's website portal
router.post('/send-email', requireAdmin, async (req, res) => {
  try {
    const { refNumber, subject, body, templateName, requestDocLabel } = req.body;
    if (!refNumber || !subject || !body)
      return res.status(400).json({ error: 'refNumber, subject, and body are required.' });

    const applicant = await Applicant.findOne({ refNumber: refNumber.trim().toUpperCase() });
    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    const fillPlaceholders = (text) => String(text || '')
      .replace(/\[Applicant Name\]/g, applicant.firstName || '')
      .replace(/\[Application ID\]/g, applicant.refNumber || '')
      .replace(/\[Ref Number\]/g, applicant.refNumber || '')
      .replace(/\[Batch Code\]/g, applicant.batchCode || 'Not Assigned')
      .replace(/\[Profession\]/g, applicant.profession || '');

    const finalSubject = fillPlaceholders(subject);
    const finalBody    = fillPlaceholders(body);

    // Save directly to EmailLog so it appears immediately on the applicant's portal
    await EmailLog.create({
      applicantId: applicant._id,
      templateName: templateName || 'Portal Notice',
      subject: finalSubject,
      body: finalBody,
      sentBy: req.admin?.email || 'Admin'
    });

    // Optionally also create a matching document upload slot on the applicant's portal
    const docLabel = String(requestDocLabel || '').trim().slice(0, 100);
    if (docLabel) {
      await Applicant.updateOne(
        { _id: applicant._id },
        { $push: { requestedDocuments: { label: docLabel } } }
      );
    }

    res.json({
      success: true,
      message: docLabel
        ? `Delivered to ${applicant.firstName}'s portal with upload slot for "${docLabel}".`
        : `Delivered directly to ${applicant.firstName}'s portal.`
    });
  } catch (err) {
    console.error('❌ [Send Portal Notice]:', err);
    res.status(500).json({ error: 'Failed to deliver message to portal.', details: err.message });
  }
});

// GET /api/track/email-logs/:applicantId — admin views email history
router.get('/email-logs/:applicantId', requireAdmin, async (req, res) => {
  try {
    const logs = await EmailLog.find({ applicantId: req.params.applicantId }).sort({ sentAt: -1, createdAt: -1 });
    res.json({ success: true, logs });
  } catch (err) {
    console.error('❌ [Email Logs]:', err);
    res.status(500).json({ error: 'Failed to fetch email logs.', details: err.message });
  }
});

// POST /api/track/request-document — admin requests a specific document from applicant
router.post('/request-document', requireAdmin, async (req, res) => {
  try {
    const { refNumber, docLabel } = req.body;
    if (!refNumber || !docLabel)
      return res.status(400).json({ error: 'refNumber and docLabel are required.' });

    const applicant = await Applicant.findOne({ refNumber: refNumber.trim().toUpperCase() });
    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    // Add the document request to the applicant
    await Applicant.updateOne(
      { _id: applicant._id },
      { $push: { requestedDocuments: { label: docLabel } } }
    );

    // Also post as a NEW unread message on the applicant's portal so they notice it immediately
    await EmailLog.create({
      applicantId: applicant._id,
      templateName: 'Document Request',
      subject: `New Document Request: ${docLabel}`,
      body: `Hello ${applicant.firstName},\n\nOur team has requested the following document for your application (${applicant.refNumber}): "${docLabel}".\n\nPlease upload it directly in the Documents & Requests section on your portal.`,
      sentBy: req.admin?.email || 'Admin',
    });

    res.json({ success: true, message: `Document request for "${docLabel}" posted as a new message on ${applicant.firstName}'s portal.` });
  } catch (err) {
    console.error('❌ [Request Document]:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

// POST /api/track/batch/close — admin closes a batch (no new applicants)
router.post('/batch/close', requireAdmin, async (req, res) => {
  try {
    const { batchCode } = req.body;
    if (!batchCode) return res.status(400).json({ error: 'batchCode is required.' });

    const batch = await Batch.findOneAndUpdate(
      { batchCode: batchCode.trim().toUpperCase() },
      { isClosed: true, isFull: true, closedAt: new Date() },
      { returnDocument: 'after' }
    );
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });

    res.json({ success: true, message: `Batch ${batchCode} is now closed.`, batch });
  } catch (err) {
    console.error('❌ [Close Batch]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// GET /api/track/batch/export/:batchCode — export batch as CSV
router.get('/batch/export/:batchCode', requireAdmin, async (req, res) => {
  try {
    const batchCode = req.params.batchCode.toUpperCase();
    const applicants = await Applicant.find({ batchCode }).select('-password -verificationToken').lean();

    if (!applicants.length) return res.status(404).json({ error: 'No applicants found in this batch.' });

    const headers = ['Ref Number','First Name','Last Name','Email','Phone','Profession','Experience','Country','Qualification','Status','Verified','Applied Date'];
    const rows = applicants.map(a => [
      a.refNumber, a.firstName, a.lastName, a.email, a.phone || '',
      a.profession, a.experience || '', a.country || '', a.qualification || '',
      a.status || 'Pending', a.isVerified ? 'Yes' : 'No',
      a.createdAt ? new Date(a.createdAt).toLocaleDateString() : ''
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${batchCode}-applicants.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('❌ [Export CSV]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// GET /api/track/analytics — admin analytics data
router.get('/analytics', requireAdmin, async (req, res) => {
  try {
    const all = await Applicant.find().select('status profession country createdAt isVerified').lean();

    const total     = all.length;
    const approved  = all.filter(a => a.status === 'Approved').length;
    const rejected  = all.filter(a => a.status === 'Rejected').length;
    const pending   = all.filter(a => a.status === 'Pending').length;
    const verified  = all.filter(a => a.isVerified).length;

    // Last 30 days daily counts
    const now = Date.now();
    const daily = {};
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now - i * 86400000);
      daily[d.toISOString().slice(0,10)] = 0;
    }
    all.forEach(a => {
      const day = new Date(a.createdAt).toISOString().slice(0,10);
      if (daily[day] !== undefined) daily[day]++;
    });

    // Country distribution (top 10)
    const countryMap = {};
    all.forEach(a => { if (a.country) countryMap[a.country] = (countryMap[a.country] || 0) + 1; });
    const countries = Object.entries(countryMap).sort((a,b) => b[1]-a[1]).slice(0,10)
      .map(([country, count]) => ({ country, count }));

    // Profession split
    const profMap = {};
    all.forEach(a => { profMap[a.profession] = (profMap[a.profession] || 0) + 1; });
    const professions = Object.entries(profMap).map(([profession, count]) => ({ profession, count }));

    res.json({
      total, approved, rejected, pending, verified,
      approvalRate: total > 0 ? Math.round((approved / total) * 100) : 0,
      daily: { labels: Object.keys(daily), data: Object.values(daily) },
      countries,
      professions,
    });
  } catch (err) {
    console.error('❌ [Analytics]:', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// GET /api/track/pixel/:logId.gif — Email tracking pixel
router.get('/pixel/:logId.gif', async (req, res) => {
  const buf = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  try {
    const { logId } = req.params;
    await EmailLog.updateOne(
      { _id: logId, openedAt: null },
      { $set: { openedAt: new Date() } }
    );
  } catch (err) {
    // Fail silently so pixel still loads
  }
  res.set('Content-Type', 'image/gif');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.send(buf);
});

// PUT /api/track/document-status — Admin updates status of an uploaded document
router.put('/document-status', requireAdmin, async (req, res) => {
  try {
    const { applicantId, docId, status, adminNote } = req.body;
    if (!applicantId || !docId || !status) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }

    const applicant = await Applicant.findById(applicantId);
    if (!applicant) return res.status(404).json({ error: 'Applicant not found.' });

    const doc = applicant.requestedDocuments.id(docId);
    if (!doc) return res.status(404).json({ error: 'Document request not found.' });

    doc.status = status;
    if (adminNote !== undefined) doc.adminNote = adminNote;

    await applicant.save();
    res.json({ success: true, message: `Document marked as ${status}.` });
  } catch (err) {
    console.error('❌ [Update Document Status]:', err);
    res.status(500).json({ error: 'Server error.', details: err.message });
  }
});

module.exports = router;
