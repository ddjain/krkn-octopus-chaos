# Krkn — Octopus Chaos

Open `index.html` in any browser for offline practice, or run the Docker
Compose stack for ranked play.

## Run the stack

Copy `.env.example` to `.env`, set an admin username and strong, distinct
passwords for the admin and PostgreSQL, then start the stack.

```sh
cp .env.example .env
# Edit .env before starting.
docker compose up --build
```

Open [http://localhost:8080](http://localhost:8080). PostgreSQL is reachable
inside Compose, and rankings persist in the `krkn-data` volume. Change
`KRKN_PORT` if the default app port is in use.

Select **Leaderboard** from the title screen to see all rankings, 10 per page,
without entering player details or starting a dive. Ranked play requires a
nickname and an email. The leaderboard shows each email's highest verified
score across browsers. Email matching ignores case and surrounding spaces.
Earlier results without emails are still ranked by their original guest ID.

For remote access, keep the Compose port bound to loopback and put it behind
an HTTPS reverse proxy. Set `APP_ORIGIN` to the HTTPS origin and `TRUST_PROXY`
to the proxy address or subnet seen by Express. Configure that proxy to
overwrite forwarded address and protocol headers. Basic authentication sends
the admin credentials with each request, so use HTTPS for remote admin calls.

## Admin API

Use the backend's `ADMIN_USERNAME` and `ADMIN_PASSWORD`. With curl, pass the
username alone to get a password prompt.

```sh
curl --user '<admin-username>' http://localhost:8080/api/admin/leaderboard
```

The admin response includes the leaderboard generation, ranked entries with
private prize-contact emails, and any held runs. Use `?page=2` for the next 10
ranked entries, and `?heldPage=2` to page through held runs independently.
Email is self-reported and intended for contacting a potential prize winner.

To clear the leaderboard, submit the current generation from the admin
response. The example uses generation `1`. Reset removes scores and emails in
that generation and invalidates its unfinished ranked dives. Retrying with the
old generation returns HTTP 409.

```sh
curl --user '<admin-username>' http://localhost:8080/api/admin/leaderboard/reset \
  -H 'Content-Type: application/json' --data '{"generation":1}'
```

See [plan.md](plan.md) for the API and scoring design.
