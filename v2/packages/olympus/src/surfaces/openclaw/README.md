# OpenClaw Surface (Lane L5a)

Thin OpenClaw plugin client for the local Olympus 2.0 engine (`/v1` over loopback HTTP).

## Files this lane makes

None. This surface is a `/v1` HTTP client only: it creates no files of its own and never opens any
file in the Olympus data folder.

For `text_attachment` direct sends, attachment bytes are handed to OpenClaw's outbound media store
(`saveMediaBuffer`, subdir `'outbound'`) with a sanitized `.txt` filename from
`sanitizeAttachmentName`. OpenClaw's media store and durable delivery queue own the resulting file
path and lifetime, and neither the filename nor any host/SDK diagnostic string reaches the model.
