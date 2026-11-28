import { repository } from '../storage/repository';
import { createSessionStore } from './session-store';
import { chatTransport } from '../services/chat-client';

import { removeTraces, writeRecord } from '../evaluation/store';
import type { Trace } from '../evaluation/types';

const saveTrace = (trace: Trace) => writeRecord('trace/' + trace.id, trace);
export const useAppStore = createSessionStore(repository, chatTransport, saveTrace, removeTraces);
