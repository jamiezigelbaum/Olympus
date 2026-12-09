/**
 * Arm C for M0 test 6: the real Olympus 2.0 tool table, generated (not hand-copied) by
 * gen-arm-c-tool-table.ts from commit cf5f11e97e003b083de122111163f3523ac8451b,
 * v2/packages/olympus/src/surfaces/tools.ts, built with createToolTable({ limits: DEFAULT_LIMITS, registry }) from @olympus/memory-core, registry x, whatsapp, gmail, dropbox.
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
  "source_commit": "cf5f11e97e003b083de122111163f3523ac8451b",
  "source_path": "v2/packages/olympus/src/surfaces/tools.ts",
  "built_with": "createToolTable({ limits: DEFAULT_LIMITS, registry }) from @olympus/memory-core, registry x, whatsapp, gmail, dropbox",
  "serialized_chars": 12154,
  "tools": [
    {
      "name": "olympus_list",
      "description": "Browse metadata, chats, folders, or exact counts without a model. Use for recent items, counts, or any ask naming a chat, folder, sender, person, source, media kind, attachments, or date range without a topic query — never olympus_search. Not for full text (olympus_read) or synthesis (olympus_answer).",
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
            "description": "Source ID(s): \"x\", \"whatsapp\", \"gmail\", \"dropbox\"."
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
      "description": "Read exact verbatim text of items, a span, a chat, or filtered messages without a model, or send exact text to the owner. Use for exact quotes, transcripts, or a named chat, folder, sender, person, or date range without a topic query — never olympus_search. Not for browsing/counts (olympus_list) or synthesis (olympus_answer).",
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
                "description": "Source ID(s): \"x\", \"whatsapp\", \"gmail\", \"dropbox\"."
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
      "description": "Find items by words, phrases, filenames, description, or meaning without synthesis; combine with filters when named. Never use olympus_search for a named chat, folder, sender, person, or date range without a topic query — use olympus_list or olympus_read instead. Not for full text (olympus_read) or synthesis (olympus_answer).",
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
                "description": "Source ID(s): \"x\", \"whatsapp\", \"gmail\", \"dropbox\"."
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
                "description": "Source ID(s): \"x\", \"whatsapp\", \"gmail\", \"dropbox\"."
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
      "description": "Manage Olympus on owner turns: status, doctor, setup, privacy, people, models, or undo. Pass op and fields for setup, privacy, people, and models. Give targets by name directly (no lookup first); an ID from an earlier result is accepted instead (never both), and several matches return candidates with nothing changed. Some changes need the owner's tap; the result says when.",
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
            "description": "setup: connect_source(source, account_id?), disconnect_source(source?, account_id?), sync_now(source?, account_id?), set_folder_sync_mode(folder, sync_mode), import_archive(archive_path, source?), open_dashboard_link, set_limit(limit_name, limit_value), set_policy(policy_prompt?, secure_send_mode?), continue_spending_cap(bucket, new_daily_cap_microusd?), register_secure_agent(agent_name), revoke_secure_agent(agent_name); privacy: set_item_level(item, level), set_rule(target_kind, target, level), remove_rule(rule_id), inspect_item(item), sample_labelled(sample_size?), list_rules(target_kind?, target?); people: list, merge(person, other_person), split(person, identity_id, display_name?), rename(person, display_name), not_the_same(person, other_person), tag_about(person, target_kind, target); models: show, set_job_models(job, model_short_names). Targets (person, other_person, folder, target, item) take a name; an earlier *_id works instead (never both); multiple matches return candidates unchanged."
          },
          "detail": {
            "type": "string",
            "enum": [
              "summary",
              "full"
            ],
            "description": "For status."
          },
          "fix": {
            "type": "boolean",
            "description": "For doctor."
          },
          "source": {
            "type": "string",
            "description": "Source ID: \"x\", \"whatsapp\", \"gmail\", \"dropbox\"."
          },
          "account_id": {
            "type": "string"
          },
          "folder": {
            "type": "string",
            "description": "Folder name or path."
          },
          "folder_id": {
            "type": "string",
            "description": "Prior folder ID (not with folder)."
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
          "item": {
            "type": "string",
            "description": "Item title."
          },
          "item_id": {
            "type": "string",
            "description": "Prior item ID (not with item)."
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
            ],
            "description": "Rule target kind (tag_about: folder or item)."
          },
          "target": {
            "type": "string",
            "description": "Target name."
          },
          "target_id": {
            "type": "string",
            "description": "Prior target ID (not with target)."
          },
          "rule_id": {
            "type": "string"
          },
          "sample_size": {
            "type": "integer",
            "minimum": 1
          },
          "person": {
            "type": "string",
            "description": "Person name."
          },
          "person_id": {
            "type": "string",
            "description": "Prior person ID (not with person)."
          },
          "other_person": {
            "type": "string",
            "description": "Other person name."
          },
          "other_person_id": {
            "type": "string",
            "description": "Prior other person ID (not with other_person)."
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
            "type": "string",
            "description": "For undo."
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
