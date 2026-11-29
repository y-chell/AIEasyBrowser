const { saveFeedback } = require('../insights.ts');
const { usageScope } = require('../usage.ts');
const result = saveFeedback(
  { goal: 'fixture', problem: 'fixture feedback', outcome: 'completed' },
  usageScope('fixture', 'http://localhost/browser'),
  'test',
);
process.send(result.id);
