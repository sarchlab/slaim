# Notifications: hear from Slaim when you are not on its website

Everything that Slaim's policy agent says is on the website. Slaim can also reach you elsewhere, in
two ways that do not depend on each other. Each user sets them on the Account page; who sets nothing
gets nothing.

| | Mail | Webhook |
| --- | --- | --- |
| Tells you | when something waits for you | every message of the policy agent, and the end of each job |
| Goes to | your mail address | a service of yours, at an address you enter |
| Needs | an admin who has set up a mail server | nothing |

Both are about your own jobs and sessions only, also if you are an admin.

## Mail

You get a mail in two cases:

- The policy agent has asked you something, and after 10 minutes nobody has replied.
- The policy agent says that somebody has to act, e.g. as a machine lacks a program that your job
  needs. That goes out after a minute. On the website such a message is marked "needs somebody to
  act".

You get none for its other messages, nor when a job ends. Between two mails are at least 10 minutes:
what comes up meanwhile goes into the next one together. Nothing is sent about what somebody has
replied to by then. A mail shows up to 20 messages, each with a link to it. Reply there, as replies
to the mail are not read.

To get mail, enter your address on the Account page and open the link that is sent there, within a
day and where you are logged in to Slaim. Without a mail server the page does not offer it.

### Set up a mail server

For admins: Admin > Notifications. Any server that takes mail by SMTP will do, such as your
organization's or that of a mail service. Enter what it tells you:

| Field | What |
| --- | --- |
| Server, Port | Usually port 587 or 465. |
| Username, Password | The login for SMTP. Mail services often give a key for this, which is not the password of their website nor the key for their API. Leave both empty for a server that needs no login. |
| Sender address | Where the mail comes from. The server must allow it: mail services want you to verify the address, or its domain, first. |

On port 465 the connection is encrypted from the start, on any other port with STARTTLS. Only a
server that needs no login may do without. Slaim refuses a server whose certificate is not valid.
The password is stored in the database and never shown again. With another server it has to be
entered again.

Then send a test mail, and look whether it arrives: some services accept a mail and drop it later,
e.g. because of its sender. If the server fails later on, the same tab shows why. Slaim tries again
after a minute, then after longer and longer pauses of up to an hour, and gives up on a mail after a
day. If the server refuses the address of one user, that mail is not tried again, and the user sees
why on the Account page.

## Webhook

Enter the address of your service on the Account page. Slaim sends a `POST` there for each event.
The address must be public and begin with `https://`; Slaim does not call addresses in its own
network.

When you save the address, you are shown a secret, once: with it your service can
[check](#check-the-signature) that a call comes from Slaim. Saving an address again, also the same
one, makes a new secret. "Send a test" sends an event of the type `test`.

An agent can do the same with your API token: `PUT /api/notifications/webhook` with `{"url":
"https://…"}` answers with the `secret`, `POST /api/notifications/webhook/test` sends the test, `GET
/api/notifications` tells how it goes, and `DELETE /api/notifications/webhook` ends it.

### What is sent

A message of the policy agent in one of your sessions, or in the session of one of your jobs:

```json
{
  "type": "message",
  "timestamp": "2027-03-01T14:05:11.000Z",
  "data": {
    "id": 812,
    "sessionId": 97,
    "jobId": 41,
    "jobName": "parameter sweep",
    "text": "epyc-020 lacks c++filt: 31 tasks failed there. Please install it, or ask an admin to.",
    "question": false,
    "needsAction": true,
    "at": 1803909911000,
    "url": "https://slaim.example.com/jobs/41"
  }
}
```

`question` says that the agent waits for a reply, `needsAction` that somebody has to do something.
`jobId` and `jobName` are null in a session that is not a job's. `url` is where a person reads the
message and replies. A program can reply too: `POST /api/sessions/97/messages`.

The end of one of your jobs:

```json
{
  "type": "job.ended",
  "timestamp": "2027-03-01T18:40:02.000Z",
  "data": {
    "id": 41,
    "name": "parameter sweep",
    "sessionId": 97,
    "state": "failed",
    "taskCounts": { "succeeded": 969, "failed": 31 },
    "url": "https://slaim.example.com/jobs/41"
  }
}
```

`state` is `succeeded`, `failed` (at least one task failed) or `cancelled`, as it was when the job
ended. An open job ends once it is closed and its last task has ended.

Ignore types and fields that you do not know: more may come.

### What your service has to do

- **Answer with a status from 200 to 299 within 10 seconds.** What else you answer is not read. If
  you have much to do for an event, store it and do that afterwards.
- **Accept an event twice.** If your answer is lost, Slaim sends it again, with the same
  `webhook-id`.

If a call fails, Slaim tries again after a minute, then after longer and longer pauses of up to an
hour. The events after it wait, so that they arrive in their order. What could not be delivered for
a day is dropped. Redirects are not followed. The Account page shows why the last call failed.

### Check the signature

Calls are signed as [Standard Webhooks](https://www.standardwebhooks.com) describes, which has
libraries for many languages. Each has three headers:

| Header | What |
| --- | --- |
| `webhook-id` | The event's name, the same each time it is sent. |
| `webhook-timestamp` | When the call was made, in seconds since 1970. |
| `webhook-signature` | `v1,` and the Base64 form of the signature. |

The signature is the HMAC-SHA256 of the id, the timestamp and the body as it was received, with dots
between them. The key is what follows `whsec_` in the secret, decoded from Base64. In Python:

```python
import base64, hashlib, hmac, time

def is_from_slaim(secret: str, headers, body: bytes) -> bool:
    name, at = headers["webhook-id"], headers["webhook-timestamp"]
    key = base64.b64decode(secret.removeprefix("whsec_"))
    signed = f"{name}.{at}.".encode() + body
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    # An old call may have been recorded and sent again by somebody else.
    return hmac.compare_digest(expected, headers["webhook-signature"]) and abs(time.time() - int(at)) < 300
```
