import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { renderEmailHtml as renderPreview } from '../src/shared/emailTemplate/renderTemplate.ts';
import type { EmailBlock } from '../src/types/emailTemplate.ts';

const require = createRequire(import.meta.url);
const { renderEmailHtml: renderServer } = require('../api/src/email/renderTemplate.ts') as {
  renderEmailHtml: (blocks: EmailBlock[], data: Record<string, string>) => string;
};

for (const [name, render] of [['sender', renderServer], ['preview', renderPreview]] as const) {
  test(`${name}: an existing custom template cannot omit the committed SLA instruction`, () => {
    const blocks: EmailBlock[] = [{ type: 'paragraph', text: 'Custom wording for {{requestName}}.' }];
    const before = structuredClone(blocks);
    const html = render(blocks, {
      requestName: 'RTP & PBL',
      slaInstruction: 'Please verify this request by 4 November 2026, 4:00 pm (MYT) to avoid an SLA breach.',
    });
    assert.match(html, /Custom wording for RTP &amp; PBL\./);
    assert.match(html, /Please verify this request by 4 November 2026, 4:00 pm \(MYT\) to avoid an SLA breach\./);
    assert.deepEqual(blocks, before, 'rendering must not rewrite the saved template');
  });

  test(`${name}: an instruction already included in the template is not duplicated`, () => {
    const html = render([{ type: 'paragraph', text: '{{ slaInstruction }}' }], { slaInstruction: 'Verify by the committed MYT deadline.' });
    assert.equal(html.split('Verify by the committed MYT deadline.').length - 1, 1);
  });

  test(`${name}: an instruction hidden in a link URL still needs visible text`, () => {
    const html = render([{ type: 'button', label: 'Open request', href: 'https://example.test/?note={{slaInstruction}}' }], {
      slaInstruction: 'Verify by Wednesday.',
    });
    assert.match(html, />Verify by Wednesday\.<\/p>/);
  });

  test(`${name}: notifications without SLA instructions retain their existing body`, () => {
    const blocks: EmailBlock[] = [{ type: 'paragraph', text: 'Your request was submitted.' }];
    assert.equal(render(blocks, {}), render(blocks, { slaInstruction: '   ' }));
    assert.doesNotMatch(render(blocks, {}), /SLA breach|Deadline/);
  });

  test(`${name}: parallel action instructions are complete and HTML escaped`, () => {
    const html = render([{ type: 'paragraph', text: 'Custom notification' }], {
      slaInstruction: 'Prepare by Wednesday, 4 pm.\nConfirm by Thursday, 4 pm. <script>alert(1)</script>',
    });
    assert.match(html, /Prepare by Wednesday, 4 pm\.<br\/>Confirm by Thursday, 4 pm\./);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>/);
  });
}

test('sender and admin preview render the same mandatory instruction', () => {
  const blocks: EmailBlock[] = [{ type: 'paragraph', text: 'Existing notification' }];
  const data = { slaInstruction: 'Verify by the committed deadline.' };
  assert.equal(renderServer(blocks, data), renderPreview(blocks, data));
});
