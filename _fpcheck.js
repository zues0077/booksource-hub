
const parser=require('./src/core/parser');
const a={bookSourceUrl:'http://a.com',bookSourceName:'A',searchUrl:'http://x',ruleSearch:'["same"]'};
const b={bookSourceUrl:'http://b.com',bookSourceName:'B',searchUrl:'http://x',ruleSearch:'["same"]'};
console.log('fp_a',parser.ruleFingerprint(a));
console.log('fp_b',parser.ruleFingerprint(b));
console.log('EQUAL',parser.ruleFingerprint(a)===parser.ruleFingerprint(b));
