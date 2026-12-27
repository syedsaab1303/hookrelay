#!/usr/bin/env bash
# Stops the demo server at night and starts it in the morning, to save AWS credits. Run it in AWS
# CloudShell (already signed in), not on the server: a stopped server cannot start itself.
#
#   bash aws-night-schedule.sh on        stop 01:00, start 08:00, India time, every day
#   bash aws-night-schedule.sh pause     keep the schedules but do nothing (a late interview)
#   bash aws-night-schedule.sh status    show the schedules and the server's state
#   bash aws-night-schedule.sh off       delete the schedules and the role
#
# Optional: INSTANCE_ID=i-... (default: the only instance), and other hours, for example weekdays
# 10:00 to 20:00 only:
#   STOP_CRON='0 20 * * ? *' START_CRON='0 10 ? * MON-FRI *' bash aws-night-schedule.sh on
#
# The public IP changes on every start: install scripts/deploy/setup-duckdns.sh on the server FIRST,
# or the domain keeps pointing at the old address. Safe to run twice.
set -euo pipefail

STOP_CRON="${STOP_CRON:-0 1 * * ? *}"
START_CRON="${START_CRON:-0 8 * * ? *}"
TIMEZONE="${TIMEZONE:-Asia/Kolkata}"
ROLE=hookrelay-scheduler
STOP_NAME=hookrelay-stop
START_NAME=hookrelay-start

find_instance() {
  if [[ -n "${INSTANCE_ID:-}" ]]; then return; fi
  local ids
  ids="$(aws ec2 describe-instances \
    --filters Name=instance-state-name,Values=pending,running,stopping,stopped \
    --query 'Reservations[].Instances[].InstanceId' --output text)"
  read -r -a found <<<"${ids}" || true
  if [[ ${#found[@]} -ne 1 ]]; then
    echo "Expected one instance, found ${#found[@]}: ${ids}. Set INSTANCE_ID=i-... and run again." >&2
    exit 1
  fi
  INSTANCE_ID="${found[0]}"
}

# The scheduler may start and stop this one instance and nothing else.
ensure_role() {
  local account region trust policy
  account="$(aws sts get-caller-identity --query Account --output text)"
  region="$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" \
    --query 'Reservations[0].Instances[0].Placement.AvailabilityZone' --output text)"
  region="${region%?}"
  trust='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"scheduler.amazonaws.com"},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"'"${account}"'"}}}]}'
  policy='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["ec2:StartInstances","ec2:StopInstances"],"Resource":"arn:aws:ec2:'"${region}:${account}:instance/${INSTANCE_ID}"'"}]}'
  if ! aws iam get-role --role-name "${ROLE}" >/dev/null 2>&1; then
    aws iam create-role --role-name "${ROLE}" --assume-role-policy-document "${trust}" >/dev/null
  fi
  aws iam put-role-policy --role-name "${ROLE}" --policy-name start-stop --policy-document "${policy}"
  ROLE_ARN="arn:aws:iam::${account}:role/${ROLE}"
}

put_schedule() { # name, cron, EC2 action, state
  local verb=create-schedule attempt
  if aws scheduler get-schedule --name "$1" >/dev/null 2>&1; then verb=update-schedule; fi
  # A new role takes a few seconds before the scheduler may use it.
  for attempt in 1 2 3 4 5 6; do
    if aws scheduler "${verb}" --name "$1" --state "$4" \
      --schedule-expression "cron($2)" --schedule-expression-timezone "${TIMEZONE}" \
      --flexible-time-window '{"Mode":"OFF"}' \
      --target '{"Arn":"arn:aws:scheduler:::aws-sdk:ec2:'"$3"'","RoleArn":"'"${ROLE_ARN}"'","Input":"{\"InstanceIds\":[\"'"${INSTANCE_ID}"'\"]}"}' \
      >/dev/null; then
      echo "$1: cron($2) ${TIMEZONE}, $4"
      return
    fi
    if [[ ${attempt} -lt 6 ]]; then
      echo "   attempt ${attempt} failed, trying again in 5 s" >&2
      sleep 5
    fi
  done
  echo "Could not save $1: see the AWS error above." >&2
  exit 1
}

case "${1:-}" in
  on | pause)
    state=ENABLED
    if [[ "$1" == pause ]]; then state=DISABLED; fi
    find_instance
    ensure_role
    # Start first: if the second call fails, the server is left running rather than stopped for good.
    put_schedule "${START_NAME}" "${START_CRON}" startInstances "${state}"
    put_schedule "${STOP_NAME}" "${STOP_CRON}" stopInstances "${state}"
    ;;
  status)
    find_instance
    aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --output table \
      --query 'Reservations[].Instances[].{Id:InstanceId,State:State.Name,PublicIp:PublicIpAddress}'
    for name in "${STOP_NAME}" "${START_NAME}"; do
      aws scheduler get-schedule --name "${name}" --output table \
        --query '{Name:Name,When:ScheduleExpression,Zone:ScheduleExpressionTimezone,State:State}'
    done
    ;;
  off)
    for name in "${STOP_NAME}" "${START_NAME}"; do
      aws scheduler delete-schedule --name "${name}" && echo "${name}: deleted"
    done
    aws iam delete-role-policy --role-name "${ROLE}" --policy-name start-stop
    aws iam delete-role --role-name "${ROLE}"
    echo "Role deleted. If the server is stopped now, start it in the EC2 console."
    ;;
  *)
    echo "Usage: bash aws-night-schedule.sh on|pause|status|off" >&2
    exit 1
    ;;
esac
