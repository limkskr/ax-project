// Local development uses the same CPU encoder backend as the Oregon host.
import { fileURLToPath } from 'node:url';
process.env.GENAIUS_ENCODER_BACKEND ??= 'cpu';
process.env.GENAIUS_PYTHON ??= fileURLToPath(new URL(
  process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));
