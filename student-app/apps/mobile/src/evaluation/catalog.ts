import data from './questions.json';
import type { Script } from './types';

const catalog: { id: string; conversations: Script[] } = data;
export default catalog;
