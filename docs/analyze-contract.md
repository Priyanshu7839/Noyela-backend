# Analyze contract

This is the current analyze route contract. The route now accepts one front-facing image, as requested for the Noyela scan flow.

## Route and request

- Route: `POST /api/analyze` on the router exported by `faceanalysis.route.js`, mounted at `/api` in `index.js`.
- Content type: `multipart/form-data`.
- File field: `images`.
- Required files: exactly 1 front-facing image.
- Per-file upload limit: 10 MiB (`10 * 1024 * 1024` bytes), enforced by Multer.
- Accepted file media type: any MIME type beginning with `image/`; the controller does not further verify image decoding before forwarding.
- Additional images are not accepted.
- No transcript field is read or passed into the analysis prompt.

## Responses

All responses are JSON.

| HTTP | Shape | When |
| --- | --- | --- |
| 400 | `{"success":false,"message":"Please upload the required front-facing facial image."}` | No files provided |
| 400 | `{"success":false,"message":"Exactly one front-facing facial image is required.","received":N}` | File count is not 1 |
| 200 | `{"success":true,"data":<parsed model JSON>}` | Model returns an analysis whose `status` is not `error` |
| 422 | `{"success":false,"data":<parsed model JSON>}` | Model returns parsed analysis with `status: "error"` |
| 500 | `{"success":false,"message":"Facial analysis failed.","error":"<error message>"}` | Upload processing, OpenAI call, or JSON parsing throws |

The controller sends the one front-facing image and `MasterPrompt` to the OpenAI Responses API, currently using `gpt-5.6`. The report's inner data schema is defined by the prompt. The controller itself does not save reports to a database; `reportTrigger` stores the unchanged route response in `scan_reports` after calling this endpoint.
