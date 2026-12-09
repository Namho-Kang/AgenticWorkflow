import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '../spec/workflow.schema.json');

export function readSpecVersion() {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const ver = schema?.properties?.specVersion?.default || schema?.properties?.specVersion?.const;
  if (!ver || typeof ver !== 'string') {
    throw new Error(`Missing specVersion default in ${SCHEMA_PATH}`);
  }
  return ver;
}

export const SPEC_VERSION = readSpecVersion();
export const SPEC_VERSION_PATTERN = /^\d+\.\d+$/;
