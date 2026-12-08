/**
 * Arm C for M0 test 6: the real Olympus 2.0 tool table, generated (not hand-copied) from
 * lane L5t round 3, commit 73c09c23642365c8178224a05d3f849e8cd1b763,
 * v2/packages/olympus/src/surfaces/tools.ts, built with createToolTable({ limits: DEFAULT_LIMITS }) from @olympus/memory-core, no registry.
 * `serialized_chars` is JSON.stringify of [{name, description, inputSchema}] for the five tools.
 * Regenerate only from a pinned commit; this file is plain data so the OpenClaw plugin loader
 * (no import.meta, no JSON imports) can load it.
 */

export interface ArmCToolTable {
  source_commit: string;
  source_path: string;
  built_with: string;
  serialized_chars: number;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
}

export const ARM_C_TOOL_TABLE: ArmCToolTable = {
  "source_commit": "73c09c23642365c8178224a05d3f849e8cd1b763",
  "source_path": "v2/packages/olympus/src/surfaces/tools.ts",
  "built_with": "createToolTable({ limits: DEFAULT_LIMITS }) from @olympus/memory-core, no registry",
  "serialized_chars": 10590,
  "tools": [
    {
      "name": "olympus_list",
      "description": "Browse metadata, chats, folders, or exact counts without a model. Use for recent items, counts, or any ask naming a chat, folder, sender, person, source, media kind, attachments, or date range without a topic query \u2014 never olympus_search. Not for full text (olympus_read) or synthesis (olympus_answer).",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "source": {
            "oneOf": [
              {
                "type": "string"
              },
              {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            ],
            "description": "Source ID(s) from connected sources."
          },
          "account_id": {
            "type": "string"
          },
          "conversation_id": {
            "type": "string"
          },
          "conversation_query": {
            "type": "string",
            "description": "Chat name."
          },
          "folder": {
            "type": "string",
            "description": "Folder, label, tag, or notebook."
          },
          "person": {
            "type": "string",
            "description": "Person name/handle/phone/email (incl. doc mentions)."
          },
          "author": {
            "type": "string",
            "description": "Sender/author only."
          },
          "from_me": {
            "type": "boolean"
          },
          "parent_item_id": {
            "type": "string",
            "description": "Parent item ID (attachments)."
          },
          "has_attachment": {
            "type": "boolean"
          },
          "media_kind": {
            "oneOf": [
              {
                "type": "string",
                "enum": [
                  "text",
                  "audio",
                  "image",
                  "document",
                  "bookmark",
                  "email",
                  "video"
                ]
              },
              {
                "type": "array",
                "items": {
                  "type": "string",
                  "enum": [
                    "text",
                    "audio",
                    "image",
                    "document",
                    "bookmark",
                    "email",
                    "video"
                  ]
                }
              }
            ],
            "description": "audio=voice notes, image=photos."
          },
          "date_field": {
            "type": "string",
            "enum": [
              "authored_at",
              "saved_at"
            ]
          },
          "after": {
            "type": "number",
            "description": "Epoch ms."
          },
          "before": {
            "type": "number",
            "description": "Epoch ms."
          },
          "kind": {
            "type": "string",
            "enum": [
              "items",
              "conversations",
              "folders",
              "count"
            ]
          },
          "group_by": {
            "type": "string",
            "enum": [
              "source",
              "folder",
              "chat",
              "person",
              "year"
            ]
          },
          "sort": {
            "type": "string",
            "enum": [
              "newest_saved",
              "newest_authored",
              "oldest_authored"
            ]
          },
          "limit": {
            "type": "integer",
            "description": "Max rows (default 20, max 100).",
            "minimum": 1
          },
          "cursor": {
            "type": "string"
          },
          "call_id": {
            "type": "string",
            "description": "Prior call_id."
          }
        }
      }
    },
    {
      "name": "olympus_read",
      "description": "Read exact verbatim text of items, a span, a chat, or filtered messages without a model, or send exact text to the owner. Use for exact quotes, transcripts, or a named chat, folder, sender, person, or date range without a topic query \u2014 never olympus_search. Not for browsing/counts (olympus_list) or synthesis (olympus_answer).",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "item_ids": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Item IDs to read verbatim (max 10)."
          },
          "conversation_id": {
            "type": "string",
            "description": "Chat ID to read in order."
          },
          "last_n": {
            "type": "integer",
            "description": "Recent messages (default 50, max 200).",
            "minimum": 1
          },
          "filter": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "source": {
                "oneOf": [
                  {
                    "type": "string"
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  }
                ],
                "description": "Source ID(s) from connected sources."
              },
              "account_id": {
                "type": "string"
              },
              "conversation_id": {
                "type": "string"
              },
              "conversation_query": {
                "type": "string",
                "description": "Chat name."
              },
              "folder": {
                "type": "string",
                "description": "Folder, label, tag, or notebook."
              },
              "person": {
                "type": "string",
                "description": "Person name/handle/phone/email (incl. doc mentions)."
              },
              "author": {
                "type": "string",
                "description": "Sender/author only."
              },
              "from_me": {
                "type": "boolean"
              },
              "parent_item_id": {
                "type": "string",
                "description": "Parent item ID (attachments)."
              },
              "has_attachment": {
                "type": "boolean"
              },
              "media_kind": {
                "oneOf": [
                  {
                    "type": "string",
                    "enum": [
                      "text",
                      "audio",
                      "image",
                      "document",
                      "bookmark",
                      "email",
                      "video"
                    ]
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "string",
                      "enum": [
                        "text",
                        "audio",
                        "image",
                        "document",
                        "bookmark",
                        "email",
                        "video"
                      ]
                    }
                  }
                ],
                "description": "audio=voice notes, image=photos."
              },
              "date_field": {
                "type": "string",
                "enum": [
                  "authored_at",
                  "saved_at"
                ]
              },
              "after": {
                "type": "number",
                "description": "Epoch ms."
              },
              "before": {
                "type": "number",
                "description": "Epoch ms."
              }
            }
          },
          "order": {
            "type": "string",
            "enum": [
              "newest_first",
              "oldest_first"
            ]
          },
          "cursor": {
            "type": "string"
          },
          "span": {
            "type": "object",
            "additionalProperties": false,
            "required": [
              "item_id",
              "start_char",
              "end_char"
            ],
            "properties": {
              "item_id": {
                "type": "string"
              },
              "start_char": {
                "type": "integer",
                "minimum": 0
              },
              "end_char": {
                "type": "integer",
                "minimum": 0
              },
              "widen": {
                "type": "string",
                "enum": [
                  "none",
                  "section"
                ]
              }
            }
          },
          "send_to_owner": {
            "type": "boolean",
            "description": "Send exact text directly to owner."
          },
          "call_id": {
            "type": "string",
            "description": "Prior call_id."
          }
        }
      }
    },
    {
      "name": "olympus_search",
      "description": "Find items by words, phrases, filenames, description, or meaning without synthesis; combine with filters when named. Never use olympus_search for a named chat, folder, sender, person, or date range without a topic query \u2014 use olympus_list or olympus_read instead. Not for full text (olympus_read) or synthesis (olympus_answer).",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "query"
        ],
        "properties": {
          "query": {
            "type": "string",
            "description": "Words, phrase, filename, description, or concept."
          },
          "filter": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "source": {
                "oneOf": [
                  {
                    "type": "string"
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  }
                ],
                "description": "Source ID(s) from connected sources."
              },
              "account_id": {
                "type": "string"
              },
              "conversation_id": {
                "type": "string"
              },
              "conversation_query": {
                "type": "string",
                "description": "Chat name."
              },
              "folder": {
                "type": "string",
                "description": "Folder, label, tag, or notebook."
              },
              "person": {
                "type": "string",
                "description": "Person name/handle/phone/email (incl. doc mentions)."
              },
              "author": {
                "type": "string",
                "description": "Sender/author only."
              },
              "from_me": {
                "type": "boolean"
              },
              "parent_item_id": {
                "type": "string",
                "description": "Parent item ID (attachments)."
              },
              "has_attachment": {
                "type": "boolean"
              },
              "media_kind": {
                "oneOf": [
                  {
                    "type": "string",
                    "enum": [
                      "text",
                      "audio",
                      "image",
                      "document",
                      "bookmark",
                      "email",
                      "video"
                    ]
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "string",
                      "enum": [
                        "text",
                        "audio",
                        "image",
                        "document",
                        "bookmark",
                        "email",
                        "video"
                      ]
                    }
                  }
                ],
                "description": "audio=voice notes, image=photos."
              },
              "date_field": {
                "type": "string",
                "enum": [
                  "authored_at",
                  "saved_at"
                ]
              },
              "after": {
                "type": "number",
                "description": "Epoch ms."
              },
              "before": {
                "type": "number",
                "description": "Epoch ms."
              }
            }
          },
          "sort": {
            "type": "string",
            "enum": [
              "relevance",
              "newest"
            ]
          },
          "limit": {
            "type": "integer",
            "description": "Max hits (default 20, max 50).",
            "minimum": 1
          },
          "cursor": {
            "type": "string"
          },
          "call_id": {
            "type": "string",
            "description": "Prior call_id."
          }
        }
      }
    },
    {
      "name": "olympus_answer",
      "description": "Synthesize a cited answer across many items, a whole chat/thread, or a long document with a secure model, reporting coverage gaps. Narrow with filters whenever a chat, folder, sender, person, source, or date range is named. Not for browsing/counts (olympus_list), exact text (olympus_read), or lookup (olympus_search).",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "question"
        ],
        "properties": {
          "question": {
            "type": "string",
            "description": "Question to answer with citations."
          },
          "item_ids": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "filter": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "source": {
                "oneOf": [
                  {
                    "type": "string"
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  }
                ],
                "description": "Source ID(s) from connected sources."
              },
              "account_id": {
                "type": "string"
              },
              "conversation_id": {
                "type": "string"
              },
              "conversation_query": {
                "type": "string",
                "description": "Chat name."
              },
              "folder": {
                "type": "string",
                "description": "Folder, label, tag, or notebook."
              },
              "person": {
                "type": "string",
                "description": "Person name/handle/phone/email (incl. doc mentions)."
              },
              "author": {
                "type": "string",
                "description": "Sender/author only."
              },
              "from_me": {
                "type": "boolean"
              },
              "parent_item_id": {
                "type": "string",
                "description": "Parent item ID (attachments)."
              },
              "has_attachment": {
                "type": "boolean"
              },
              "media_kind": {
                "oneOf": [
                  {
                    "type": "string",
                    "enum": [
                      "text",
                      "audio",
                      "image",
                      "document",
                      "bookmark",
                      "email",
                      "video"
                    ]
                  },
                  {
                    "type": "array",
                    "items": {
                      "type": "string",
                      "enum": [
                        "text",
                        "audio",
                        "image",
                        "document",
                        "bookmark",
                        "email",
                        "video"
                      ]
                    }
                  }
                ],
                "description": "audio=voice notes, image=photos."
              },
              "date_field": {
                "type": "string",
                "enum": [
                  "authored_at",
                  "saved_at"
                ]
              },
              "after": {
                "type": "number",
                "description": "Epoch ms."
              },
              "before": {
                "type": "number",
                "description": "Epoch ms."
              }
            }
          },
          "conversation_id": {
            "type": "string"
          },
          "deep_read": {
            "type": "boolean",
            "description": "Read long docs, threads, or folders in sections."
          },
          "call_id": {
            "type": "string",
            "description": "Prior call_id."
          }
        }
      }
    },
    {
      "name": "olympus_manage",
      "description": "Manage Olympus on owner turns: status, doctor, setup, privacy, people, models, or undo. Pass op and matching fields for setup, privacy, people, and models. Some changes take effect only after the owner's tap, and the result says when approval is needed.",
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "action"
        ],
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "status",
              "doctor",
              "setup",
              "privacy",
              "people",
              "models",
              "undo"
            ]
          },
          "op": {
            "type": "string",
            "description": "setup: connect_source, disconnect_source, sync_now, set_folder_sync_mode, import_archive, open_dashboard_link, set_limit, set_policy, continue_spending_cap, register_secure_agent, revoke_secure_agent; privacy: set_item_level, set_rule, remove_rule, inspect_item, sample_labelled, list_rules; people: list, merge, split, rename, not_the_same, tag_about; models: show, set_job_models."
          },
          "detail": {
            "type": "string",
            "enum": [
              "summary",
              "full"
            ]
          },
          "fix": {
            "type": "boolean"
          },
          "source": {
            "type": "string",
            "description": "Source ID from connected sources."
          },
          "account_id": {
            "type": "string"
          },
          "folder_id": {
            "type": "string"
          },
          "sync_mode": {
            "oneOf": [
              {
                "type": "string",
                "enum": [
                  "full",
                  "names_only",
                  "skip"
                ]
              },
              {
                "type": "null"
              }
            ]
          },
          "archive_path": {
            "type": "string"
          },
          "limit_name": {
            "type": "string"
          },
          "limit_value": {
            "type": "integer",
            "minimum": 0
          },
          "policy_prompt": {
            "type": "string"
          },
          "secure_send_mode": {
            "type": "string",
            "enum": [
              "send_it",
              "ask_me_first"
            ]
          },
          "bucket": {
            "type": "string"
          },
          "new_daily_cap_microusd": {
            "type": "integer",
            "minimum": 0
          },
          "agent_name": {
            "type": "string"
          },
          "item_id": {
            "type": "string"
          },
          "level": {
            "type": "integer",
            "enum": [
              0,
              10,
              30
            ],
            "description": "0=Private, 10=Secure, 30=Secret."
          },
          "target_kind": {
            "type": "string",
            "enum": [
              "source",
              "account",
              "folder",
              "conversation",
              "label",
              "tag",
              "notebook",
              "person",
              "item"
            ]
          },
          "target_id": {
            "type": "string"
          },
          "rule_id": {
            "type": "string"
          },
          "sample_size": {
            "type": "integer",
            "minimum": 1
          },
          "person_id": {
            "type": "string"
          },
          "other_person_id": {
            "type": "string"
          },
          "identity_id": {
            "type": "string"
          },
          "display_name": {
            "type": "string"
          },
          "job": {
            "type": "string",
            "enum": [
              "sort",
              "answer",
              "embed",
              "rerank",
              "transcribe",
              "see"
            ],
            "description": "For set_job_models."
          },
          "model_short_names": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Ordered names for set_job_models."
          },
          "change_id": {
            "type": "string"
          },
          "call_id": {
            "type": "string",
            "description": "Prior call_id."
          }
        }
      }
    }
  ]
};
