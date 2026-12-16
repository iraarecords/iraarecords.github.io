// 地図の上に置く部品（ピン・札・選択肢の吹き出し）。どの地図でも同じ見た目にするため、ここで作る。

/** 出発地・経由地・目的地のピン。先のとがった側が地点を指す。 */
export function pinElement(kind, text) {
  const pin = document.createElement('div');
  pin.className = `pin ${kind}`;
  const label = document.createElement('span');
  label.textContent = text;
  pin.append(label);
  return pin;
}

/** ピンの箱の大きさと、とがった先の位置（箱の左上から） [px]。style.css の .pin と合わせる。 */
export const PIN_SIZE = 30;
export const PIN_TIP = [15, 36];

/** 「ここで0%」「ルート2」などの札。tap が true なら押せる見た目にする。 */
export function flagElement(text, tap = false) {
  const flag = document.createElement('div');
  flag.className = tap ? 'flag tap' : 'flag';
  flag.textContent = text;
  return flag;
}

/**
 * 選択肢のボタンを並べた箱。actions は [ラベル, 実行する処理, 押せないなら true]。
 * title を空にすると見出しを付けない（地図の側で見出しを出すとき）。
 */
export function pickBox(title, actions, close) {
  const box = document.createElement('div');
  box.className = 'pick';
  if (title) {
    const heading = document.createElement('p');
    heading.textContent = title;
    box.append(heading);
  }
  for (const [label, run, disabled] of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.disabled = Boolean(disabled);
    b.addEventListener('click', () => {
      close();
      run();
    });
    box.append(b);
  }
  return box;
}
