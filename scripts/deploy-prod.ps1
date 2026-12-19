# Deploy PROD v1 (server 7100, port 8080, branch main). See C:\AI\general\7100.md
# Runs on the main PC. The actual work happens in the SYSTEM task 7100-deploy-prod:
# git fetch/checkout main/merge --ff-only + pm2 restart game.
$ErrorActionPreference = 'Stop'

$Key   = 'C:\AI\general\ssh\7100_ed25519'
$Proxy = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=no -W %h:%p root@193.124.112.208'

ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o ProxyCommand="$Proxy" -p 2223 -i $Key COMP@127.0.0.1 "schtasks /Run /TN 7100-deploy-prod"
if ($LASTEXITCODE -ne 0) { throw 'deploy trigger failed' }
Write-Host 'triggered 7100-deploy-prod'
