import {describe, expect, it} from 'vitest';
import {runNext} from './dialogue';
import {buildChatRequest, type ChatRequest} from '../domain/chat';
import type {CompletedTurn, Trace} from './types';
import type {ChatMessage} from '../domain/types';
import data from './__fixtures__/catalog.json';

const profile = {grade:'2',unitId:'computing',programId:'ai'};
function trace(question:string): Trace { return {id:'test-only',pipeline:'genaius',question,status:'completed',elapsedMs:1,steps:[]}; }
describe('공지별 독립적인 실대화 재생', () => {
  it('sends every turn in order with actual previous answers, without source or grading hints', async()=>{
    let count=0;
    for (const script of data.conversations) {
      const rows:CompletedTurn[]=[];
      for (const q of script.turns) {
        const t = await runNext(script, rows, profile,'ai-001', async req=>{
          expect(Object.keys(req).sort()).toEqual(['academicContext','messages','pipeline','professorId']);
          expect(req.pipeline).toBe('genaius'); expect(req.academicContext).toEqual(profile);
          expect(req.messages).toEqual([...rows.flatMap(x=>[{role:'user',content:x.question},{role:'assistant',content:x.answer}]),{role:'user',content:q.question}]);
          count++; return {reply:`실제 이전 전송에서 반환한 테스트 결과 ${count}`, model:'transport-test',trace:trace(q.question)};
        }); rows.push(t);
      }
    }
    expect(count).toBe(2);
  });
  it('binds a scripted review run outside model messages, without a notice title or answer key',async()=>{
    const script=data.conversations[0], q=script.turns[0];
    const meta={benchmarkId:data.id,runId:'test-run',startedAt:'2026-11-22T00:00:00.000Z'};
    await runNext(script,[],profile,'ai-001',async req=>{
      expect(req.evaluation).toEqual({...meta,conversationId:script.id,turnId:q.id});
      expect(req.messages).toEqual([{role:'user',content:q.question}]);
      expect(JSON.stringify(req.evaluation)).not.toContain(script.label);
      return {reply:'테스트 전송',model:'test',trace:trace(q.question)};
    },meta);
  });
  it('does not advance a failed or untraced turn, and refuses reordered input',async()=>{
    const s=data.conversations[0], rows:CompletedTurn[]=[];
    await expect(runNext(s,rows,profile,'ai-001',async()=>{throw Error('중단');})).rejects.toThrow('중단');
    await expect(runNext(s,rows,profile,'ai-001',async()=>({reply:'일반 대화',model:'other'}))).rejects.toThrow('실행 기록');
    const bad={...s.turns[1],answer:'x',model:'x',elapsedMs:1,trace:trace(s.turns[1].question)};
    await expect(runNext(s,[bad],profile,'ai-001',async()=>{throw Error('호출되면 안 됨');})).rejects.toThrow('순서');
  });
  it('keeps the first turn and every answer through turn eight in professor chats',()=>{
    const history:ChatMessage[]=Array.from({length:15},(_,i)=>({id:String(i),role:i%2?'assistant':'user',content:String(i)+'이전 대화'.repeat(100),status:'complete',createdAt:i}));
    const req:ChatRequest=buildChatRequest('ai-001',{...profile,studentNumber:'개인',name:'개인'},history);
    expect(req.messages).toEqual(history.map(({role,content})=>({role,content}))); expect(req.academicContext).toEqual(profile);
  });
});
