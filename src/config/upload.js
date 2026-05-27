import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// All telecaller uploads (currently: design-fee payment proofs) go here.
// Spec §11: file uploads through multer to /uploads/proofs/.
const base = process.env.UPLOADS_DIR || './uploads';
const uploadPath = resolve(__dirname, '..', '..', base, 'proofs');

if (!fs.existsSync(uploadPath)) {
  fs.mkdirSync(uploadPath, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadPath),
  filename: (req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const safe = file.originalname
      .replace(/\s+/g, '_')
      .replace(/[()]/g, '')
      .replace(/[^\w\s.-]/g, '');
    cb(null, `${unique}-${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
});

export const PROOFS_PUBLIC_PREFIX = `${process.env.UPLOADS_PUBLIC_PREFIX || '/uploads'}/proofs`;
export default upload;
