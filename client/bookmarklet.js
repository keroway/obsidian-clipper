/*
 * Chrome 用ブックマークレット（読みやすい形）
 *
 * 使い方:
 *   1. WORKER_URL を自分の値に書き換える。SECRET はダミー値のままにする
 *   2. 全文をコピーして https://chriszarate.github.io/bookmarklet/ などで minify
 *      (外部サイトに共有シークレットの実値を貼らないこと)
 *   3. 出来上がった "javascript:..." 文字列を手元のエディタに貼り、
 *      REPLACE_WITH_SHARED_SECRET を自分の値に置換する
 *      (SECRET に使える文字は Bearer トークンの A-Z a-z 0-9 - . _ ~ + / と末尾の = のみ。
 *      そのまま置換できる)
 *   4. 置換後の文字列をブックマークの URL に登録する
 *
 * 動作:
 *   現在ページの URL / タイトル / 選択範囲を Worker に POST する。
 *   成功すると右下に通知を出して 2 秒で消える。
 *
 * 参考 (ADR 0011): Worker の POST /clip は URL 以外の入力も受け付ける。
 *   - テキスト/Markdown クリップ (Content-Type: application/json):
 *       { "markdown"?: string, "text"?: string, "title"?: string, "note"?: string, "tags"?: string[] }
 *       (markdown か text のいずれかが必須。url は付けない)
 *   - 画像クリップ (Content-Type: multipart/form-data):
 *       フィールド image=<file> (必須), title? / note? / tags?(カンマ区切り) / embed?("1" で
 *       Attachments 内の画像を埋め込んだノートも同時生成)。
 *   このブックマークレットはページの URL クリップ専用なので上記は実装していないが、
 *   別途 curl やショートカットから同じ Worker に投げられる。
 */
;(() => {
  const WORKER_URL =
    'https://obsidian-clipper.<your-subdomain>.workers.dev/clip'
  const SECRET = 'REPLACE_WITH_SHARED_SECRET'

  const sel = String(window.getSelection() || '')
  const payload = {
    url: location.href,
    title: document.title,
    selection: sel || undefined,
  }

  // 軽量トースト
  const toast = (msg, ok) => {
    const el = document.createElement('div')
    el.textContent = msg
    Object.assign(el.style, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      zIndex: 2147483647,
      padding: '10px 14px',
      borderRadius: '8px',
      fontSize: '14px',
      color: '#fff',
      background: ok ? '#16a34a' : '#dc2626',
      boxShadow: '0 4px 12px rgba(0,0,0,.2)',
      fontFamily: 'system-ui, sans-serif',
    })
    document.body.appendChild(el)
    setTimeout(() => el.remove(), 2200)
  }

  fetch(WORKER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + SECRET,
    },
    body: JSON.stringify(payload),
  })
    .then((r) =>
      r.text().then((body) => {
        let j
        try {
          j = JSON.parse(body)
        } catch (_) {
          // 非 JSON / 空本文: HTTP ステータスと本文先頭をそのまま見せる
        }
        return { ok: r.ok, status: r.status, body, j }
      }),
    )
    .then(({ ok, status, body, j }) => {
      if (
        ok &&
        j &&
        j.ok === false &&
        j.duplicate === true &&
        typeof j.path === 'string' &&
        j.path
      ) {
        // 重複時は本文を書かないので、選択した抜粋は保存されていない (#725)
        const note = sel.trim() ? ' (今回の選択範囲は未保存)' : ''
        toast('Already saved' + note + ': ' + j.path, false)
        return
      }
      if (
        ok &&
        j &&
        j.ok === true &&
        !j.duplicate &&
        typeof j.path === 'string' &&
        j.path
      ) {
        const failed = []
        if (j.fetchFailed) failed.push('本文取得')
        if (j.summaryFailed) failed.push('要約')
        if (j.tagsFailed) failed.push('タグ生成')
        if (j.indexFailed) failed.push('重複検知インデックス更新')
        if (failed.length) {
          toast('Saved (' + failed.join('・') + '失敗): ' + j.path, false)
        } else {
          toast('Saved: ' + j.path, true)
        }
        return
      }
      const detail = j ? JSON.stringify(j) : body.slice(0, 200)
      toast('Error ' + status + (detail ? ': ' + detail : ''), false)
    })
    .catch((e) => toast('Network error: ' + e.message, false))
})()
