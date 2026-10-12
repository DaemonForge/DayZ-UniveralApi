# Universal Framework - MongoDB Guide

This document covers MongoDB installation, configuration, and maintenance for Universal Framework.

## Table of Contents

1. [Overview](#overview)
2. [Installation](#installation)
3. [Configuration](#configuration)
4. [Database Collections](#database-collections)
5. [Maintenance](#maintenance)
6. [Troubleshooting](#troubleshooting)
7. [Backup and Recovery](#backup-and-recovery)

---

## Overview

Universal Framework uses MongoDB as its primary data store. MongoDB is a document-oriented NoSQL database that stores data in flexible, JSON-like documents.

### Why MongoDB?

- **Flexible Schema**: Game data can vary between mods and items
- **JSON Native**: DayZ data is naturally JSON-formatted
- **Scalability**: Handles large amounts of player and object data
- **Performance**: Fast reads and writes for real-time game data

### Minimum Requirements

- MongoDB 4.4 or later (5.0+ recommended)
- At least 1GB RAM dedicated to MongoDB
- SSD storage recommended for better performance
- Storage space depends on player count and mod usage

---

## Installation

### Windows Installation

#### Using Windows Package Manager (Recommended)

```powershell
winget install MongoDB.Server
```

#### Manual Installation

1. Download MongoDB Community Server from https://www.mongodb.com/try/download/community
2. Run the installer
3. Select "Complete" installation
4. Check "Install MongoDB as a Service"
5. Keep the default data directory (`C:\Program Files\MongoDB\Server\X.X\data`)
6. Complete the installation

#### Verify Installation

```powershell
# Check service status
Get-Service -Name MongoDB

# Should output: Running
```

### Linux Installation

#### Debian/Ubuntu

```bash
# Import MongoDB public key
curl -fsSL https://pgp.mongodb.com/server-7.0.asc | \
   sudo gpg -o /usr/share/keyrings/mongodb-server-7.0.gpg --dearmor

# Add repository (Ubuntu 22.04 example)
echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg ] https://repo.mongodb.org/apt/ubuntu jammy/mongodb-org/7.0 multiverse" | \
   sudo tee /etc/apt/sources.list.d/mongodb-org-7.0.list

# Install
sudo apt update
sudo apt install -y mongodb-org

# Start and enable
sudo systemctl start mongod
sudo systemctl enable mongod
```

#### Fedora/RHEL/CentOS

```bash
# Create repo file
cat <<EOF | sudo tee /etc/yum.repos.d/mongodb-org-7.0.repo
[mongodb-org-7.0]
name=MongoDB Repository
baseurl=https://repo.mongodb.org/yum/redhat/\$releasever/mongodb-org/7.0/x86_64/
gpgcheck=1
enabled=1
gpgkey=https://pgp.mongodb.com/server-7.0.asc
EOF

# Install
sudo dnf install -y mongodb-org

# Start and enable
sudo systemctl start mongod
sudo systemctl enable mongod
```

#### Verify Installation

```bash
sudo systemctl status mongod
mongosh --eval "db.version()"
```

---

## Configuration

### Connection String

The UF Server Service connects to MongoDB using a connection string in `config.json`:

```json
{
    "DBServer": "mongodb://localhost:27017",
    "DB": "DayZ"
}
```

A database created by V1 (Universal API) can be reused; the service migrates it on first boot - see [Upgrading from V1](01_Installation.md#upgrading-from-v1-universal-api). Back it up first.

### Connection String Formats

**Local MongoDB (default):**
```
mongodb://localhost:27017
```

**Remote MongoDB:**
```
mongodb://192.168.1.100:27017
```

**With Authentication:**
```
mongodb://username:password@localhost:27017
```

**MongoDB Atlas (Cloud):**
```
mongodb+srv://username:password@cluster0.xxxxx.mongodb.net
```

### MongoDB Configuration (Optional)

The default MongoDB configuration works for most setups. For advanced configurations, edit the MongoDB config file:

**Windows:** `C:\Program Files\MongoDB\Server\X.X\bin\mongod.cfg`
**Linux:** `/etc/mongod.conf`

Example configuration:
```yaml
storage:
  dbPath: /var/lib/mongodb
  journal:
    enabled: true
  wiredTiger:
    engineConfig:
      cacheSizeGB: 1  # Adjust based on available RAM

net:
  port: 27017
  bindIp: 127.0.0.1  # Use 0.0.0.0 for remote access

security:
  authorization: disabled  # Enable for production with auth
```

### Enabling Authentication (Recommended for Production)

1. Connect to MongoDB:
   ```bash
   mongosh
   ```

2. Create admin user:
   ```javascript
   use admin
   db.createUser({
     user: "admin",
     pwd: "your-secure-password",
     roles: [ { role: "userAdminAnyDatabase", db: "admin" } ]
   })
   ```

3. Create database user for UF:
   ```javascript
   use DayZ
   db.createUser({
     user: "ufservice",
     pwd: "your-secure-password",
     roles: [ { role: "readWrite", db: "DayZ" } ]
   })
   ```

4. Enable authentication in MongoDB config:
   ```yaml
   security:
     authorization: enabled
   ```

5. Restart MongoDB and update UF config:
   ```json
   {
     "DBServer": "mongodb://ufservice:your-secure-password@localhost:27017/DayZ"
   }
   ```

---

## Database Collections

Universal Framework creates the following collections in the database:

### Objects

Stores mod-specific object data (bases, storage, custom items, etc.)

| Field | Description |
|-------|-------------|
| `_id` | MongoDB document ID |
| `ObjectId` | Custom object identifier |
| `Mod` | Mod name that owns this data |
| `data` | The actual object data (JSON). V1 stored it as `Data`; renamed once at boot |
| `AllowedPlayers`, `AccessRules` | Secure Objects access control (only on objects saved with SecureSave/SetAccess) |

**Indexes:**
- `{ ObjectId: 1, Mod: 1 }` unique

### Players

Stores player data and Discord linking information

| Field | Description |
|-------|-------------|
| `_id` | MongoDB document ID |
| `GUID` | Player's GUID (SHA-256 of the SteamID64, base64url) |
| `AUTH` | Last player token issued |
| `Discord` | Discord link: `{ id, username, globalName, avatar }` |
| `Public` | Public per-mod data: `Public.<ModName>` |
| `[ModName]` | Per-mod player data |

**Indexes:**
- `{ GUID: 1 }` unique
- `{ GUID: 1, AUTH: 1 }`
- `{ "Discord.id": 1 }` unique, partial (documents where `Discord.id` is a string)

### Globals

Stores global mod state (server-wide data)

| Field | Description |
|-------|-------------|
| `_id` | MongoDB document ID |
| `Mod` | Mod name |
| `Data` | Global data object |

**Indexes:**
- `{ Mod: 1 }` unique (the `/Status` health check writes the `UniversalApiStatus` document here)

### Messages / MessagesMeta / PlayerMessagesStatus

Message queue data: the messages, per-queue settings (`order`, `allowPlayerWrites`, `resetAt`, `kind`) and per-reader pointers.

| Field (Messages) | Description |
|-------|-------------|
| `_id` | MongoDB document ID |
| `Mod` | Mod name |
| `Queue` | Queue name |
| `Message` | Message content (string or object) |
| `createdAt` | Timestamp |

**Indexes:**
- `Messages { Mod: 1, Queue: 1, createdAt: 1, _id: 1 }` (the legacy 3-key index is dropped), plus a TTL on `createdAt` when `MessageRetentionDays > 0`
- `MessagesMeta { Mod: 1, Queue: 1 }` unique, `PlayerMessagesStatus { Mod: 1, Queue: 1, playerGuid: 1 }` unique (legacy duplicates are collapsed at boot)

### Logs

`/Logger` entries (`ServerId`, `LoggedDateTime`, `ClientId`, `ClientType` + the posted fields). Index on `LoggedDateTime`, as a TTL when `LogRetentionDays > 0`.

### Chats / ChatSummaries / Threads

Store AI chat sessions (messages embedded), chat/thread summaries, and the stored (retired) OpenAI assistant threads. `Chats`, `ChatSummaries`, and `Threads` each carry a `Mod` field used by the per-mod data purge (a summary copies its parent's `Mod` at creation). Documents created before the `Mod` field was added (or without a mod name passed at creation) are not purgeable per-mod - remove them by date instead (see Cleaning Old Data below). Indexes: `Chats { Mod }`, `{ ChatId }`, `{ "Messages.MessageId" }`; `ChatSummaries { Mod }`, `{ SummaryId }`, a partial unique `{ ChatId }` over `Status: "Pending"`; `Threads { Mod }`; TTLs on `Chats.lastUpdated` and `ChatSummaries.createdAt` when `ChatRetentionDays > 0`. `ttsJobs` (TTS jobs) expire after 24 h.

---

## Maintenance

### Index Creation

UF Service verifies every index listed above on **every boot** (idempotent; nothing is rebuilt once it exists) and logs `Database indexes verified` or `Database indexes verified with N failure(s)`. Set `"SkipIndexCreation": true` to opt out. The legacy `CreateIndexes` key is ignored.

If a unique index cannot be built because of duplicate rows, the service logs `Could not create UNIQUE index on <name>; falling back to a non-unique index` and keeps running. Remove the duplicates (and drop the non-unique index it created), then restart.

Retention TTLs (`LogRetentionDays`, `MessageRetentionDays`, `ChatRetentionDays`) are applied here too, as indexes named `uf_retention`; a changed value is updated in place with `collMod`. With a retention of `0` the service removes only its own `uf_retention` index: an auto-delete (TTL) index you created by hand under another name is kept. Index builds and the V1 migration run on a separate maintenance connection without the 25 s limit that game requests get. A TTL deletes **existing** documents older than the window, not only new ones.

### Monitoring Database Size

**Using MongoDB Shell:**
```javascript
use DayZ
db.stats()
```

**Check collection sizes:**
```javascript
db.Objects.stats().size
db.Players.stats().size
db.Globals.stats().size
```

### Cleaning Old Data

Prefer the retention settings in `config.json` (`LogRetentionDays`, `MessageRetentionDays`, `ChatRetentionDays`) and `POST /Messages/Purge/:Mod/:Queue`; the manual commands below do the same by hand.

**Remove old AI chat sessions (older than 30 days):**
```javascript
use DayZ
// Delete the summaries first, then the chats. Both store createdAt.
db.ChatSummaries.deleteMany({
  createdAt: { $lt: new Date(Date.now() - 30*24*60*60*1000) }
})
db.Chats.deleteMany({
  createdAt: { $lt: new Date(Date.now() - 30*24*60*60*1000) }
})
```

**Remove orphaned messages:**
```javascript
db.Messages.deleteMany({
  createdAt: { $lt: new Date(Date.now() - 7*24*60*60*1000) }
})
```

### Compacting Database

After deleting significant data, compact the database to reclaim space:

```javascript
use DayZ
db.runCommand({ compact: "Objects" })
db.runCommand({ compact: "Players" })
```

---

## Troubleshooting

### MongoDB Won't Start

**Windows:**
```powershell
# Check service logs
Get-EventLog -LogName Application -Source MongoDB -Newest 10

# Try starting manually to see errors
& "C:\Program Files\MongoDB\Server\X.X\bin\mongod.exe" --dbpath "C:\data\db"
```

**Linux:**
```bash
# Check systemd logs
sudo journalctl -u mongod -n 50

# Check MongoDB log file
sudo tail -50 /var/log/mongodb/mongod.log
```

### Common Startup Errors

| Error | Solution |
|-------|----------|
| `dbpath does not exist` | Create the data directory manually |
| `Address already in use` | Another process is using port 27017 |
| `Insufficient permissions` | Check file ownership and permissions |
| `WiredTiger error` | Disk space issue or corrupted data |

### UF Service Can't Connect

**Check MongoDB is running:**
```bash
# Windows
Get-Service MongoDB

# Linux
sudo systemctl status mongod
```

**Test connection manually:**
```bash
mongosh mongodb://localhost:27017
```

**Common connection errors:**

| Error | Cause | Solution |
|-------|-------|----------|
| `Connection refused` | MongoDB not running | Start MongoDB service |
| `Authentication failed` | Wrong credentials | Verify username/password |
| `Network timeout` | Firewall or network issue | Check firewall rules |
| `SSL handshake failed` | SSL configuration mismatch | Verify SSL settings |

---

## Backup and Recovery

### Manual Backup

**Using mongodump:**
```bash
mongodump --db DayZ --out /path/to/backup/$(date +%Y%m%d)
```

**Windows:**
```powershell
& "C:\Program Files\MongoDB\Server\X.X\bin\mongodump.exe" --db DayZ --out "C:\backups\$(Get-Date -Format yyyyMMdd)"
```

### Automated Backups (Linux)

Create a backup script `/usr/local/bin/backup-mongodb.sh`:
```bash
#!/bin/bash
BACKUP_DIR="/var/backups/mongodb"
DATE=$(date +%Y%m%d_%H%M%S)
mongodump --db DayZ --out "$BACKUP_DIR/$DATE"
# Keep only last 7 days
find $BACKUP_DIR -type d -mtime +7 -exec rm -rf {} +
```

Add to crontab:
```bash
0 3 * * * /usr/local/bin/backup-mongodb.sh
```

### Restore from Backup

```bash
mongorestore --db DayZ /path/to/backup/DayZ
```

**Warning:** This will merge with existing data. To replace completely:
```bash
mongosh --eval "use DayZ; db.dropDatabase()"
mongorestore --db DayZ /path/to/backup/DayZ
```

### Point-in-Time Recovery

For production systems, consider enabling:
- Replica sets for high availability
- Oplog for point-in-time recovery
- MongoDB Atlas for managed backups

---

## Performance Tips

1. **SSD Storage**: Use SSD for the data directory
2. **RAM Allocation**: Ensure WiredTiger cache has adequate RAM
3. **Indexes**: Verify indexes are created (check logs)
4. **Connection Pooling**: UF Service uses connection pooling by default
5. **Monitor Slow Queries**: Enable profiling for troubleshooting
   ```javascript
   db.setProfilingLevel(1, { slowms: 100 })
   ```

---

## Security Recommendations

1. **Enable Authentication**: Use username/password for production
2. **Bind to localhost**: Only allow local connections if possible
3. **Firewall Rules**: Block port 27017 from external access
4. **Regular Updates**: Keep MongoDB updated for security patches
5. **Encrypted Connections**: Use TLS for remote connections

## Tags
`operators`, `mongodb`, `database`, `maintenance`, `security`, `performance`, `how-to`, `doc-usage`
