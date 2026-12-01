#!/usr/bin/env bash
# 把 aliyun hologram execute-statement 的查询结果分页导出为 CSV / TXT。
# 用法: ./holo2csv.sh '<SQL>' [输出文件]
#   HOLO_FMT=csv(默认)|txt   txt 为无表头、字段以制表符分隔
#   HOLO_NULL_EMPTY=1        把服务端的 \N 空值写成空（默认保留 \N）
# 说明: 服务端单次最多 1000 行，脚本按页循环拉取；SQL 需自带稳定的 ORDER BY 以保证分页不重不漏。
set -euo pipefail

SQL="${1:?用法: $0 '<SQL>' [输出文件]}"
FMT="${HOLO_FMT:-csv}"
OUT="${2:-holo_$(date +%Y%m%d_%H%M%S).$FMT}"

case "$FMT" in csv|txt) ;; *) echo "HOLO_FMT 只支持 csv 或 txt" >&2; exit 2 ;; esac

INSTANCE_ID="${HOLO_INSTANCE_ID:-hgprecn-cn-fou3tiulz001}"
DB_NAME="${HOLO_DB_NAME:-db_holo_daojia}"
REGION="${HOLO_REGION:-cn-beijing}"
PAGE_SIZE="${HOLO_PAGE_SIZE:-1000}"
NULL_EMPTY="${HOLO_NULL_EMPTY:-0}"

# 服务端把每个字段都序列化成 JSON 字符串，NULL 是 "\N"
nullish='if . == null then "" elif $null_empty and . == "\\N" then "" else (. | tostring) end'

: > "$OUT"
offset=0
page=0
while :; do
  resp="$(aliyun hologram execute-statement \
    --instance-id "$INSTANCE_ID" --db-name "$DB_NAME" --region "$REGION" \
    --max-rows "$PAGE_SIZE" --sql "$SQL LIMIT $PAGE_SIZE OFFSET $offset")"

  ok="$(jq -r '.data.results[0].success' <<< "$resp")"
  [ "$ok" = "true" ] || { echo "SQL 执行失败: $(jq -c '.data.results[0] | {success, error}' <<< "$resp")" >&2; exit 1; }

  recs="$(jq '.data.results[0].records | length' <<< "$resp")"
  page=$((page + 1))

  # csv 只在首页写一次表头；txt 不要表头
  if [ "$FMT" = csv ] && [ "$offset" -eq 0 ]; then
    jq -r '.data.results[0].columnMetadata | map(.name) | @csv' <<< "$resp" >> "$OUT"
  fi
  [ "$recs" -gt 0 ] || break

  if [ "$FMT" = csv ]; then
    sep='map('"$nullish"') | @csv'
  else
    sep='map('"$nullish"') | join("\t")'
  fi
  body="$(jq -r --argjson null_empty "$([ "$NULL_EMPTY" = 1 ] && echo true || echo false)" \
    ".data.results[0].records[] | $sep" <<< "$resp")"

  if [ "$(grep -c '' <<< "$body")" -ne "$recs" ]; then
    echo "警告: 第 $page 页有字段含换行，记录数与实际行数不一致" >&2
  fi
  # truncated=true 且本页没取满，说明是 --max-bytes(默认 10MB) 截断而非行数上限
  if [ "$(jq -r '.data.results[0].truncated' <<< "$resp")" = "true" ] && [ "$recs" -lt "$PAGE_SIZE" ]; then
    echo "警告: 第 $page 页被 max-bytes 截断($recs/$PAGE_SIZE 行)，数据不完整" >&2
    exit 1
  fi

  printf '%s\n' "$body" >> "$OUT"
  echo "第 $page 页: $recs 行" >&2

  [ "$recs" -lt "$PAGE_SIZE" ] && break
  offset=$((offset + PAGE_SIZE))
  # 本页取满但已无后续数据时，下一轮 recs=0 会自然退出
done

total=$(( $(grep -c '' < "$OUT" || true) ))   # 空文件时 grep 返回 1，不能让 set -e 杀掉
[ "$FMT" = csv ] && [ "$total" -gt 0 ] && total=$((total - 1))   # 扣掉表头
echo "已导出: $OUT ($total 行数据, 格式 $FMT)" >&2
