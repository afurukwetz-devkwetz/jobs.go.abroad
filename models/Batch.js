const mongoose = require('mongoose');

const BATCH_SIZE = parseInt(process.env.BATCH_SIZE) || 20;

const BatchSchema = new mongoose.Schema({
  profession:  { type: String, required: true },   // e.g. "nurse"
  batchCode:   { type: String, required: true, unique: true }, // e.g. "NRS-B001"
  batchNumber: { type: Number, required: true },   // 1, 2, 3 ...
  count:       { type: Number, default: 0 },       // current members
  maxSize:     { type: Number, default: BATCH_SIZE },
  isFull:      { type: Boolean, default: false },
  isClosed:    { type: Boolean, default: false },  // admin manually closed this batch
  closedAt:    { type: Date },
  createdAt:   { type: Date, default: Date.now }
});

// Prefix map for each profession (unique 3-letter codes)
BatchSchema.statics.PREFIX = {
  nurse:                    'NRS',
  caregiver:                'CGV',
  construction:             'CON',
  truck:                    'TRK',
  gardener:                 'GRD',
  factory_worker:           'FAC',
  storekeeper:              'STK',
  massage_therapist:        'MSG',
  occupational_therapist:   'OCT',
  social_worker:            'SOC',
  electrician:              'ELC',
  plumber:                  'PLM',
  welder:                   'WLD',
  carpenter:                'CRP',
  pharmacist:               'PHM',
  physiotherapist:          'PHY',
  chef:                     'CHF',
  hotel_manager:            'HTM',
  teacher:                  'TCH',
  early_childhood_educator: 'ECE',
  farm_worker:              'FRM',
  agronomist:               'AGR',
  agricultural_engineer:    'AGE',
  housekeeper:              'HSK',
  operator:                 'OPR',
};

/**
 * Find the active (non-full, non-closed) batch for a profession,
 * or create a new one with a collision-safe batchCode.
 */
BatchSchema.statics.getOrCreate = async function(profession) {
  const prof = String(profession || 'general').trim().toLowerCase();
  const prefix = this.PREFIX[prof] || 'GEN';

  // Find open batch for this profession
  let batch = await this.findOne({ profession: prof, isFull: false, isClosed: { $ne: true } });
  if (batch) return batch;

  // Find highest existing batchNumber for this prefix (not just this profession) to avoid GEN-B001 collisions
  const latestWithPrefix = await this.findOne({ batchCode: new RegExp(`^${prefix}-B\\d+$`) })
    .sort({ batchNumber: -1 })
    .select('batchNumber')
    .lean();

  let nextNum = (latestWithPrefix?.batchNumber || 0) + 1;

  for (let attempt = 0; attempt < 25; attempt++) {
    const batchCode = `${prefix}-B${String(nextNum).padStart(3, '0')}`;
    try {
      batch = await this.create({ profession: prof, batchCode, batchNumber: nextNum });
      return batch;
    } catch (err) {
      if (err && err.code === 11000) {
        // Another profession or concurrent request used this batchCode — check if an open batch appeared or bump number
        const existingOpen = await this.findOne({ profession: prof, isFull: false, isClosed: { $ne: true } });
        if (existingOpen) return existingOpen;
        nextNum += 1;
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Could not allocate unique batchCode for profession "${prof}"`);
};

/**
 * Add an applicant to the batch. Mark full if limit reached.
 */
BatchSchema.statics.addMember = async function(batchId) {
  const batch = await this.findById(batchId);
  batch.count += 1;
  if (batch.count >= batch.maxSize) batch.isFull = true;
  await batch.save();
  return batch;
};

module.exports = mongoose.model('Batch', BatchSchema);
