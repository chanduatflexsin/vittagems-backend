import { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import { NotFoundError, ValidationError } from '../../utils/errors';

const prisma = new PrismaClient();

/**
 * Supporting evidence for a settlement: a bank statement, payment receipt or
 * screenshot that DAO members read alongside the bank reference.
 *
 * Files are written under PROOF_STORAGE_DIR under a generated key, never under
 * the name the client supplied, so an uploaded name can never escape the
 * directory or overwrite anything. The original name is kept only as metadata.
 */

export const ALLOWED_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

/** Browsers report an empty or generic type for some files (.csv, .heic, .docx): fall back to the extension. */
export const mimeFromFilename = (name: string) => {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const ext2mime: Record<string, string> = { jpeg: 'image/jpeg', ...Object.fromEntries(Object.entries(ALLOWED_TYPES).map(([m, e]) => [e, m])) };
  return ext2mime[ext];
};

const VIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'text/csv']);

export class DocumentService {
  static get maxBytes() {
    return env.PROOF_MAX_MB * 1024 * 1024;
  }

  static async storageDir() {
    const dir = path.resolve(env.PROOF_STORAGE_DIR);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  static async save(args: {
    clientId: string;
    proposalId?: string | null;
    depositId?: string | null;
    withdrawalId?: string | null;
    kind: 'DEPOSIT_PROOF' | 'PAYOUT_PROOF';
    filename: string;
    mimeType: string;
    body: Buffer;
    uploadedBy: string;
  }) {
    let mimeType = (args.mimeType || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_TYPES[mimeType] && (!mimeType || mimeType === 'application/octet-stream' || mimeType === 'binary/octet-stream')) {
      mimeType = mimeFromFilename(args.filename || '') || mimeType;
    }
    if (!ALLOWED_TYPES[mimeType]) {
      throw new ValidationError(
        `Unsupported file type "${mimeType || 'unknown'}". Allowed: images (png, jpg, gif, webp, heic), PDF, text/CSV, Word and Excel documents.`,
      );
    }
    if (!args.body?.length) throw new ValidationError('The uploaded file is empty');
    if (args.body.length > this.maxBytes) {
      throw new ValidationError(`File is larger than the ${env.PROOF_MAX_MB} MB limit`);
    }

    const sha256 = crypto.createHash('sha256').update(args.body).digest('hex');
    const storageKey = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ALLOWED_TYPES[mimeType]}`;
    const dir = await this.storageDir();
    await fs.writeFile(path.join(dir, storageKey), args.body);

    // Keep the client's name for display only, stripped of any path.
    const filename = path.basename(args.filename || 'upload').slice(0, 180) || 'upload';

    const doc = await prisma.proofDocument.create({
      data: {
        clientId: args.clientId,
        proposalId: args.proposalId ?? null,
        depositId: args.depositId ?? null,
        withdrawalId: args.withdrawalId ?? null,
        kind: args.kind,
        filename,
        mimeType,
        sizeBytes: args.body.length,
        sha256,
        storageKey,
        uploadedBy: args.uploadedBy,
      },
    });
    logger.info(`Proof document ${doc.id} (${filename}, ${args.body.length} bytes) stored for ${args.depositId ? `deposit ${args.depositId}` : `withdrawal ${args.withdrawalId}`}`);
    return this.serialize(doc);
  }

  static serialize(d: {
    id: string; kind: string; filename: string; mimeType: string; sizeBytes: number; sha256: string; uploadedBy: string; createdAt: Date;
  }) {
    return {
      documentId: d.id,
      kind: d.kind,
      filename: d.filename,
      mimeType: d.mimeType,
      sizeBytes: d.sizeBytes,
      sha256: d.sha256,
      viewable: VIEWABLE.has(d.mimeType),
      uploadedBy: d.uploadedBy,
      createdAt: d.createdAt,
    };
  }

  static async listForDeposit(depositId: string) {
    return prisma.proofDocument.findMany({ where: { depositId, kind: 'DEPOSIT_PROOF' }, orderBy: { createdAt: 'asc' } });
  }

  static async listForWithdrawal(withdrawalId: string) {
    return prisma.proofDocument.findMany({ where: { withdrawalId, kind: 'PAYOUT_PROOF' }, orderBy: { createdAt: 'asc' } });
  }

  /**
   * The bytes32 proof hash written on-chain: the SHA-256 of the evidence. One document ->
   * its own SHA-256; several -> SHA-256 over their sorted SHA-256 digests (order independent).
   * Throws if there is no evidence at all: a proof hash is never invented.
   */
  static computeProofHash(docs: { sha256: string }[], what: string): string {
    if (!docs.length) {
      throw new ValidationError(`Upload at least one ${what} document before submitting: its SHA-256 is the on-chain proof hash.`);
    }
    if (docs.length === 1) return '0x' + docs[0].sha256;
    const digest = crypto.createHash('sha256').update(docs.map((d) => d.sha256).sort().join('')).digest('hex');
    return '0x' + digest;
  }

  /** Read a document back. `clientId` restricts a client to its own uploads; DAO members pass none. */
  static async read(documentId: string, clientId?: string) {
    const doc = await prisma.proofDocument.findUnique({ where: { id: documentId } });
    if (!doc || (clientId && doc.clientId !== clientId)) throw new NotFoundError('Document not found');

    const dir = await this.storageDir();
    const file = path.join(dir, path.basename(doc.storageKey));
    try {
      return { doc, body: await fs.readFile(file) };
    } catch {
      throw new NotFoundError('The stored file for this document is missing');
    }
  }
}
