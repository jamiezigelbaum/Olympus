import { describe, expect, test } from '../../../testkit.ts';
import { renderPrivacyItemsTab } from '../src/screens/privacy-items.ts';

describe('Dashboard Privacy -> Your items withheld attribution', () => {
  test('renders Waiting to sort, By rule, By judge, and pending burst counts', () => {
    const html = renderPrivacyItemsTab({
      items: [
        {
          item_id: 'i-pending',
          title: 'Unsorted email',
          conversation_id: null,
          conversation_title: null,
          sender_name: 'Mark',
          source: 'sample-mail',
          media_kind: 'email',
          timestamp: 1_700_000_000_000,
          secure: true,
          tier_source: 'pending',
          preview: 'Waiting for sort',
        },
        {
          item_id: 'i-rule',
          title: 'Private note',
          conversation_id: null,
          conversation_title: null,
          sender_name: 'Alice',
          source: 'sample-chat',
          media_kind: 'text',
          timestamp: 1_700_000_001_000,
          secure: true,
          tier_source: 'owner_rule',
          preview: 'Rule protected',
        },
        {
          item_id: 'i-judge',
          title: 'Judged doc',
          conversation_id: null,
          conversation_title: null,
          sender_name: null,
          source: 'sample-docs',
          media_kind: 'document',
          timestamp: 1_700_000_002_000,
          secure: true,
          tier_source: 'judge',
          preview: 'Judged confidential',
        },
        {
          item_id: 'm1',
          title: null,
          conversation_id: 'conv-wa-1',
          conversation_title: 'Founders Group',
          sender_name: 'Bob',
          source: 'sample-chat',
          media_kind: 'text',
          timestamp: 1_700_000_003_000,
          secure: true,
          tier_source: 'pending',
          preview: 'First message',
        },
        {
          item_id: 'm2',
          title: null,
          conversation_id: 'conv-wa-1',
          conversation_title: 'Founders Group',
          sender_name: 'Bob',
          source: 'sample-chat',
          media_kind: 'text',
          timestamp: 1_700_000_004_000,
          secure: true,
          tier_source: 'pending',
          preview: 'Second message',
        },
      ],
      itemRules: new Map(),
      conversationRules: new Map(),
      nextCursor: null,
      sources: ['sample-mail', 'sample-chat', 'sample-docs'],
      activeQuery: '',
      activeSource: '',
      activeMediaKind: '',
    });

    expect(html).toContain('Waiting to sort');
    expect(html).toContain('Waiting to sort (Confidential)');
    expect(html).toContain('By rule');
    expect(html).toContain('By judge');
    expect(html).toContain('2 waiting to sort');
  });
});
