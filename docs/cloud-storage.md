# Cloud storage for Play Segment footage

**Track on cloud** uploads each Play Segment's range of the converted video to a private Cloudflare R2 bucket, where the cloud worker reads it ([ADR 0019](adr/0019-vision-tasks-may-run-on-a-serverless-gpu.md)). Local tracking needs none of this.

## What goes in the bucket

- `footage/<video sha256>/<start frame>-<end frame>.mp4`: a stream-copied clip of one Play Segment. The key depends only on the video's bytes and the range, so a range already in the bucket is never uploaded again. Clips expire after 14 days.
- `results/<Task Kind>/<cache key>`: a Vision Task's payload. Results don't expire.

## One-off bucket setup

These commands use [Wrangler](https://developers.cloudflare.com/workers/wrangler/). Run `npx wrangler login` first. The bucket name below is an example.

1. Create the bucket. New R2 buckets are private.

   ```sh
   npx wrangler r2 bucket create pb-tokei-footage
   ```

2. Keep it private. Don't connect a custom domain, and make sure the public `r2.dev` URL is off:

   ```sh
   npx wrangler r2 bucket dev-url disable pb-tokei-footage
   ```

3. Expire footage after 14 days. The rule covers only the `footage/` prefix, so results stay.

   ```sh
   npx wrangler r2 bucket lifecycle add pb-tokei-footage --name footage-14d --prefix footage/ --expire-days 14
   npx wrangler r2 bucket lifecycle list pb-tokei-footage
   ```

4. Create an API token. In the Cloudflare dashboard, open **R2 > Manage API tokens > Create API token**, choose **Object Read & Write**, and scope it to this bucket only. Copy the Access Key ID and Secret Access Key. The secret is shown once.

   Use a bucket that holds nothing but pb-tokei's footage and results. An R2 API token cannot be narrowed to a prefix, and Object Read & Write can list the bucket. [ADR 0019](adr/0019-vision-tasks-may-run-on-a-serverless-gpu.md) accepts that scope on a dedicated bucket. pb-tokei itself never lists the bucket.

## Credentials

In the web or desktop app, open **Settings > Cloud storage**. Enter your Cloudflare account ID, bucket name, Access Key ID, and Secret Access Key. Select **Check and save** to check that the app can reach the bucket and save the credentials. Use the Object Read & Write token from the bucket setup above.

The local server saves the credentials in `r2.json` in the per-user pb-tokei state directory, with owner-only file permissions on Unix. This file contains the keys in plaintext. The web and desktop apps share it when they use the same state directory. Never put credentials in `state.json`, the Rally Log folder, or the repository.

### Environment variables

For unattended setup, set all four environment variables when launching pb-tokei. The app uses the saved credentials when present. **Remove saved credentials** clears the saved connection and restores the environment fallback.

| Variable | Value |
| --- | --- |
| `PB_TOKEI_R2_ACCOUNT_ID` | Your Cloudflare account ID. The endpoint is `https://<account id>.r2.cloudflarestorage.com` |
| `PB_TOKEI_R2_ACCESS_KEY_ID` | The token's Access Key ID |
| `PB_TOKEI_R2_SECRET_ACCESS_KEY` | The token's Secret Access Key |
| `PB_TOKEI_R2_BUCKET` | The bucket name, e.g. `pb-tokei-footage` |

If there is no saved connection and a variable is missing, cloud storage is unconfigured.

## Uploads

Clips upload in 8 MiB parts. An interrupted upload resumes from the parts already in the bucket: the upload id and part size wait in a `.upload.json` file beside the local clip until the upload completes. Cancelling aborts the upload, so no partial object is left. Completion is conditional on the key being absent, so two uploads of the same clip never overwrite each other. pb-tokei never lists the bucket. It checks whether a clip exists with a HEAD request.
