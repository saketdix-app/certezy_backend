# Team Chat — server setup (one-time)

Team Chat sends new messages instantly over a WebSocket at
`/api/socket.io/`. nginx has to pass WebSocket upgrades through. Without
this, chat still works but messages only show after a refresh.

`sudo nano /etc/nginx/nginx.conf`, and inside the `server { … listen 443 ssl … }`
block for certezy.com add this **above** your existing `location /api/` block:

```nginx
    # Team Chat live updates (WebSocket)
    location /api/socket.io/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
```

Then:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

## Notes

- Only team members (Super Admin, Admin, Sub-Admin, Consultant, Exam
  Coordinator) can use chat. Students can't connect.
- Files sent in chat go to a private S3 folder `chat/r<chat id>/…` and are
  only reachable through signed links that expire after an hour.
- If you run more than one API process (pm2 cluster), Redis carries the live
  events between them. A single process needs nothing extra.
