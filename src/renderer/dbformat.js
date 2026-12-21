/* VoxStorm DB mode: a small SQL formatter. Clauses go on their own lines, list items and AND / OR are
   indented. Strings, quoted names and comments are copied untouched; DDL and procedure code keep their
   layout. window.formatSql(sql, isMySql) */
window.formatSql = (() => {
  'use strict';
  const NEW = /^(SELECT|FROM|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|OFFSET|FETCH|UNION ALL|UNION|EXCEPT|INTERSECT|SET|VALUES|INSERT INTO|UPDATE|DELETE FROM|RETURNING|WITH|ON DUPLICATE KEY UPDATE|WINDOW)$/;
  const JOIN = /^((LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|OUTER)( OUTER)? )?(JOIN|APPLY)$/;
  const LIST = /^(SELECT|WHERE|SET|FROM|GROUP BY|ORDER BY|HAVING)$/;
  const KW = new Set('SELECT FROM WHERE GROUP BY ORDER HAVING LIMIT OFFSET FETCH UNION ALL EXCEPT INTERSECT SET VALUES INSERT INTO UPDATE DELETE RETURNING WITH ON DUPLICATE KEY JOIN LEFT RIGHT FULL INNER OUTER CROSS NATURAL APPLY AND OR NOT IN IS NULL LIKE ILIKE BETWEEN EXISTS CASE WHEN THEN ELSE END AS ASC DESC DISTINCT TOP USING OVER PARTITION ROWS ONLY NEXT WINDOW TRUE FALSE'.split(' '));
  const CODE = /^(CREATE|ALTER|DROP|EXEC|EXECUTE|DECLARE|BEGIN|DELIMITER|IF|WHILE|DO)$/;

  // k: c comment, s string or quoted name, w word or number, p anything else. tight: no space before it
  function tokens(src, my) {
    const out = [];
    const re = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]\n]*\]|\$(\w*)\$[\s\S]*?\$\3\$)|([\p{L}_@#][\p{L}\p{N}_@$#]*|\d+(?:\.\d+)?)|(<=>|<>|!=|<=|>=|:=|::|\|\||->>|->|\S)/gu;
    // MSSQL and PostgreSQL strings have no backslash escapes
    const re2 = my ? re : new RegExp(re.source.replace("'(?:[^'\\\\]|\\\\.|'')*'", "'(?:[^']|'')*'"), 'gu');
    let m, end = 0;
    while ((m = re2.exec(src))) {
      let x = m[1] ? { k: 'c', v: m[1] } : m[2] ? { k: 's', v: m[2] } : m[4] ? { k: 'w', v: m[4] } : { k: 'p', v: m[5] };
      if (my && x.k === 'w' && x.v[0] === '#') { x = { k: 'c', v: /^[^\n]*/.exec(src.slice(m.index))[0] }; re2.lastIndex = m.index + x.v.length; }
      const gap = src.slice(end, m.index);
      x.tight = m.index > 0 && !gap; x.nl = gap.includes('\n') || !out.length;
      out.push(x); end = m.index + x.v.length;
    }
    return out;
  }
  const up = x => (x && x.k === 'w' ? x.v.toUpperCase() : '');

  return function formatSql(src, my) {
    const T = tokens(src, my);
    if (T.some((x, i) => CODE.test(up(x)) && (!i || T[i - 1].v === ';' || T[i - 1].k === 'c'))) return src;
    let out = '', ind = 0, clause = '', between = false, cases = 0;
    const stack = [];
    const inCall = () => stack.length > 0 && !stack[stack.length - 1].sub;
    const line = n => { out = out.replace(/[ \t]+$/, ''); if (out && !out.endsWith('\n')) out += '\n'; out += '  '.repeat(Math.max(0, n)); };
    const put = (v, glue) => { if (out && !glue && !/[\s(]$/.test(out)) out += ' '; out += v; };
    for (let i = 0; i < T.length; i++) {
      const x = T[i], prev = T[i - 1], next = T[i + 1];
      if (x.k === 'c') {
        if (x.nl) line(ind + (clause ? 1 : 0));
        put(x.v);
        if (x.v[0] !== '/' || (next && next.nl)) line(ind + (clause ? 1 : 0));
        continue;
      }
      if (x.k === 'p') {
        if (x.v === ';') { out = out.trimEnd() + ';\n\n'; ind = 0; clause = ''; stack.length = 0; cases = 0; continue; }
        if (x.v === ',') {
          out = out.trimEnd() + ',';
          if (!inCall() && !cases && !(next && next.k === 'c' && !next.nl)) line(ind + 1);
          continue;
        }
        if (x.v === '(') {
          const sub = /^(SELECT|WITH)$/.test(up(next));
          put('(', prev && x.tight && (prev.k === 'w' || prev.k === 's'));
          stack.push({ sub, ind, clause, cases });
          if (sub) { ind += 2; clause = ''; cases = 0; }
          continue;
        }
        if (x.v === ')') {
          const s = stack.pop();
          if (s && s.sub) { ({ ind, clause, cases } = s); line(ind + 1); out += ')'; } else out = out.trimEnd() + ')';
          continue;
        }
        if (x.v === '.' || x.v === '::') { out = out.trimEnd() + x.v; continue; }
        put(x.v, x.glue);
        // -1, :param, ?  keep to what follows them when they were written so
        if (next && next.tight && (/^[@:~]$/.test(x.v) || (/^[-+]$/.test(x.v) && (!prev || (prev.k === 'p' && !/^[).]$/.test(prev.v)) || KW.has(up(prev)))))) next.glue = true;
        continue;
      }
      const dotted = prev && prev.k === 'p' && (prev.v === '.' || prev.v === '::');
      if (x.k === 's' || dotted || x.glue) { put(x.v, dotted || x.glue || (x.k === 's' && x.tight && prev && prev.k === 'w' && /^[nbxe]$/i.test(prev.v))); continue; }
      let w = up(x), extra = 0;
      for (const len of [5, 3, 2]) {
        const j = T.slice(i, i + len).map(up).join(' ');
        if (NEW.test(j) || JOIN.test(j)) { w = j; extra = len - 1; break; }
      }
      if (!inCall() && NEW.test(w)) {
        if (out) line(ind);
        i += extra; put(w); clause = w;
        if (LIST.test(w)) {
          if (w === 'SELECT' && /^(DISTINCT|ALL)$/.test(up(T[i + 1]))) { put(up(T[i + 1])); i++; }
          if (!(w === 'SELECT' && up(T[i + 1]) === 'TOP')) line(ind + 1);
        }
        continue;
      }
      if (!inCall() && JOIN.test(w)) { line(ind); i += extra; put(w); clause = 'JOIN'; continue; }
      if (w === 'CASE') cases++; else if (w === 'END' && cases) cases--;
      if (w === 'BETWEEN') between = true;
      else if (/^(AND|OR)$/.test(w) && !inCall() && !cases) {
        if (between && w === 'AND') between = false; else { line(ind + 1); put(w); continue; }
      }
      put(KW.has(w) ? w : x.v);
    }
    return out.replace(/[ \t]+\n/g, '\n').trim() + (/\n$/.test(src) ? '\n' : '');
  };
})();
