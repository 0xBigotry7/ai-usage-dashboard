import assert from 'node:assert/strict';
import test from 'node:test';
import { refuses } from '../league/names.mjs';

// Stand-ins: the real words are the operator's and are not published.
const words = [{ word: 'badword', whole: 0 }, { word: 'shit', whole: 1 }, { word: 'hell', whole: 1 }, { word: 'sx', whole: 1 }, { word: '坏词', whole: 0 }, { word: '壞詞', whole: 0 }];
const no = (name) => assert.equal(refuses(name, words), true, name);
const yes = (name) => assert.equal(refuses(name, words), false, name);

test('a blocked word is found however it is written', () => {
  for (const name of ['badword', 'BadWord', 'MyBadword2', 'b.a.d.w.o.r.d', 'bad word', 'b4dw0rd', 'BÀDWORD', 'bаdwоrd', 'baaaadword', 'ｂａｄｗｏｒｄ',
    'shit', 'Holy Shit', 'sh1t', 's h i t', 'shit88', 'sx', 'S.X 250', 'HolyShit', '坏词', '我是坏词啊', '坏 词', '坏·词_2', '壞詞', 'x坏词x']) no(name);
});

test('names that only look like one stay', () => {
  for (const name of ['Push it', 'PushIt', 'Matsushita', 'Hello', 'Shell 5', 'Michelle', 'Bad', 'Word', 'bad sword', '坏', '好词', '核心小队', 'コア・チーム', "L'équipe", 'Orbit 3fa91c', 'น้ำ', '2026', 'IS HI TOM', 'Qwen 5X', 'SXSW']) yes(name);
  assert.equal(refuses('badword', []), false);
  assert.equal(refuses('anything', [{ word: ' . ', whole: 0 }]), false);
});
