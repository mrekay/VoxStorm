/* VoxStorm — code completion for the IDE and the light editor (CodeMirror 5).
   - A list while typing (or Ctrl+Space): live templates, language words, PHP functions, HTML tags and
     attributes, CSS properties and values, words of the open files, names declared in the project
     (ide:symbols, src/main/ide.js).
   - Tab after an abbreviation expands it: live templates ("doc" writes the doc block of the function
     below, "fore", "clg"…) and Emmet abbreviations in HTML (ul>li*3>a). Tab / Shift+Tab then move
     between the fields; the same field in several places is typed once.
   Editors call EdComplete.attach(cm, { file, docs, root }) and use EdComplete.tab(cm) for their Tab key. */
/* global CodeMirror, extOf, api */
(() => {
  'use strict';
  const Pos = CodeMirror.Pos, R = String.raw;
  const words = s => s.trim().split(/\s+/);

  /* ---------------- which language is at the cursor ---------------- */
  const BY_EXT = {
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', php: 'php', phtml: 'php', inc: 'php', py: 'py', go: 'go', rs: 'rs', java: 'java', kt: 'kt', dart: 'dart', cs: 'cs',
    c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', css: 'css', scss: 'css', less: 'css', html: 'html', htm: 'html', vue: 'html', xml: 'xml', svg: 'xml', sql: 'sql', sh: 'sh', bash: 'sh', ps1: 'ps', psm1: 'ps',
    md: 'text', markdown: 'text', json: 'json',
  };
  function langAt(cm, pos) {
    const X = cm.state.edc, ext = extOf((X && X.o.file()) || ''), m = cm.getModeAt(pos) || {}, name = m.name;
    if (m.helperType === 'php') return 'php';
    const mixed = /^(php\d?|phtml|phps|inc|html?|vue|jsx|tsx)$/.test(ext);
    if (mixed) {
      if (name === 'javascript') return ext === 'tsx' ? 'ts' : 'js';
      if (name === 'css') return 'css';
      if (name === 'xml') return 'html';
      return ext.startsWith('ph') || ext === 'inc' ? 'html' : BY_EXT[ext];
    }
    return BY_EXT[ext] || 'text';
  }

  /* ---------------- live templates: $1, ${1:text}, $0 (end); § is a literal $ ---------------- */
  const JS = {
    clg: ['console.log($1);$0', 'console.log'], cle: ['console.error($1);$0', 'console.error'],
    fn: ['function ${1:name}($2) {\n\t$0\n}', 'function'], afn: ['async function ${1:name}($2) {\n\t$0\n}', 'async function'], arr: ['($1) => {\n\t$0\n}', '() => {}'],
    fori: ['for (let ${1:i} = 0; ${1:i} < ${2:list}.length; ${1:i}++) {\n\t$0\n}', 'for (let i…)'], fore: ['for (const ${1:item} of ${2:list}) {\n\t$0\n}', 'for…of'], forin: ['for (const ${1:key} in ${2:obj}) {\n\t$0\n}', 'for…in'],
    if: ['if ($1) {\n\t$0\n}', 'if'], ife: ['if ($1) {\n\t$2\n} else {\n\t$0\n}', 'if / else'], wh: ['while ($1) {\n\t$0\n}', 'while'],
    sw: ['switch ($1) {\n\tcase ${2:value}:\n\t\t$0\n\t\tbreak;\n\tdefault:\n}', 'switch'], try: ['try {\n\t$1\n} catch (${2:e}) {\n\t$0\n}', 'try / catch'],
    cl: ['class ${1:Name} {\n\tconstructor($2) {\n\t\t$0\n\t}\n}', 'class'], imp: ["import { $2 } from '${1:module}';$0", 'import'], req: ["const ${1:name} = require('${2:module}');$0", 'require'],
    exp: ['export default $0', 'export default'], prom: ['new Promise((resolve, reject) => {\n\t$0\n})', 'Promise'], sto: ['setTimeout(() => {\n\t$0\n}, ${1:1000});', 'setTimeout'],
    ael: ["${1:document}.addEventListener('${2:click}', ${3:e} => {\n\t$0\n});", 'addEventListener'], qs: ["document.querySelector('$1')$0", 'querySelector'], qsa: ["document.querySelectorAll('$1')$0", 'querySelectorAll'],
    fet: ["const ${1:res} = await fetch('$2');\nconst ${3:data} = await ${1:res}.json();\n$0", 'fetch'],
  };
  const C_LIKE = {
    if: ['if ($1) {\n\t$0\n}', 'if'], ife: ['if ($1) {\n\t$2\n} else {\n\t$0\n}', 'if / else'], fori: ['for (int ${1:i} = 0; ${1:i} < ${2:n}; ${1:i}++) {\n\t$0\n}', 'for'], wh: ['while ($1) {\n\t$0\n}', 'while'],
    sw: ['switch ($1) {\n\tcase ${2:value}:\n\t\t$0\n\t\tbreak;\n\tdefault:\n\t\tbreak;\n}', 'switch'],
  };
  const TPL = {
    js: JS,
    ts: { ...JS, int: ['interface ${1:Name} {\n\t$0\n}', 'interface'], ty: ['type ${1:Name} = $0;', 'type'], en: ['enum ${1:Name} {\n\t$0\n}', 'enum'] },
    php: {
      if: ['if ($1) {\n\t$0\n}', 'if'], ife: ['if ($1) {\n\t$2\n} else {\n\t$0\n}', 'if / else'], wh: ['while ($1) {\n\t$0\n}', 'while'],
      fore: ['foreach (§${1:items} as §${2:item}) {\n\t$0\n}', 'foreach'], forek: ['foreach (§${1:items} as §${2:key} => §${3:value}) {\n\t$0\n}', 'foreach key => value'], fori: ['for (§${1:i} = 0; §${1:i} < ${2:count}; §${1:i}++) {\n\t$0\n}', 'for'],
      sw: ["switch ($1) {\n\tcase ${2:'value'}:\n\t\t$0\n\t\tbreak;\n\tdefault:\n}", 'switch'], match: ["match (${1:§value}) {\n\t${2:'a'} => $0,\n\tdefault => null,\n};", 'match'], try: ['try {\n\t$1\n} catch (${2:\\Throwable} §${3:e}) {\n\t$0\n}', 'try / catch'],
      fn: ['function ${1:name}($2)\n{\n\t$0\n}', 'function'], pubf: ['public function ${1:name}($2)\n{\n\t$0\n}', 'public function'], prif: ['private function ${1:name}($2)\n{\n\t$0\n}', 'private function'], prof: ['protected function ${1:name}($2)\n{\n\t$0\n}', 'protected function'],
      pubsf: ['public static function ${1:name}($2)\n{\n\t$0\n}', 'public static function'], con: ['public function __construct($1)\n{\n\t$0\n}', '__construct'], cl: ['class ${1:Name}\n{\n\t$0\n}', 'class'],
      eco: ["echo '$1';$0", 'echo'], prr: ['echo \'<pre>\'; print_r(${1:§var}); echo \'</pre>\';$0', 'print_r'], vd: ['var_dump(${1:§var});$0', 'var_dump'], vdd: ['var_dump(${1:§var}); die;$0', 'var_dump + die'],
      thr: ["throw new ${1:\\RuntimeException}('$2');$0", 'throw'], inco: ["require_once __DIR__ . '/${1:file}.php';$0", 'require_once'], get: ["§_GET['$1']$0", '$_GET'], pos: ["§_POST['$1']$0", '$_POST'], ses: ["§_SESSION['$1']$0", '$_SESSION'],
      hsc: ["htmlspecialchars(${1:§value}, ENT_QUOTES, 'UTF-8')$0", 'htmlspecialchars'], jres: ["header('Content-Type: application/json; charset=utf-8');\necho json_encode(${1:§data}, JSON_UNESCAPED_UNICODE);\nexit;$0", 'JSON'],
    },
    py: {
      def: ['def ${1:name}($2):\n\t${0}', 'def'], adef: ['async def ${1:name}($2):\n\t$0', 'async def'], cl: ['class ${1:Name}:\n\tdef __init__(self$2):\n\t\t$0', 'class'], if: ['if $1:\n\t$0', 'if'], ife: ['if $1:\n\t$2\nelse:\n\t$0', 'if / else'],
      fori: ['for ${1:i} in range(${2:n}):\n\t$0', 'for range'], fore: ['for ${1:item} in ${2:items}:\n\t$0', 'for in'], wh: ['while $1:\n\t$0', 'while'], try: ['try:\n\t$1\nexcept ${2:Exception} as ${3:e}:\n\t$0', 'try / except'],
      with: ["with open(${1:path}, encoding='utf-8') as ${2:f}:\n\t$0", 'with open'], main: ["if __name__ == '__main__':\n\t${1:main()}$0", '__main__'], pr: ['print($1)$0', 'print'],
    },
    go: { fn: ['func ${1:name}($2) $3 {\n\t$0\n}', 'func'], iferr: ['if err != nil {\n\treturn ${1:err}\n}$0', 'if err'], fori: ['for ${1:i} := 0; ${1:i} < ${2:n}; ${1:i}++ {\n\t$0\n}', 'for'], fore: ['for ${1:_}, ${2:v} := range ${3:list} {\n\t$0\n}', 'range'], st: ['type ${1:Name} struct {\n\t$0\n}', 'struct'], main: ['func main() {\n\t$0\n}', 'main'] },
    rs: { fn: ['fn ${1:name}($2) $3{\n\t$0\n}', 'fn'], fore: ['for ${1:item} in ${2:items} {\n\t$0\n}', 'for'], mat: ['match $1 {\n\t${2:_} => $0,\n}', 'match'], st: ['struct ${1:Name} {\n\t$0\n}', 'struct'], imp: ['impl ${1:Name} {\n\t$0\n}', 'impl'], pln: ['println!("{}", $1);$0', 'println!'], main: ['fn main() {\n\t$0\n}', 'main'] },
    java: { ...C_LIKE, psvm: ['public static void main(String[] args) {\n\t$0\n}', 'main'], sout: ['System.out.println($1);$0', 'println'], fore: ['for (${1:var} ${2:item} : ${3:items}) {\n\t$0\n}', 'for each'], cl: ['public class ${1:Name} {\n\t$0\n}', 'class'], try: ['try {\n\t$1\n} catch (${2:Exception} ${3:e}) {\n\t$0\n}', 'try / catch'] },
    kt: { fn: ['fun ${1:name}($2) {\n\t$0\n}', 'fun'], fore: ['for (${1:item} in ${2:items}) {\n\t$0\n}', 'for'], when: ['when ($1) {\n\t$2 -> $0\n}', 'when'], cl: ['class ${1:Name} {\n\t$0\n}', 'class'], main: ['fun main() {\n\t$0\n}', 'main'], if: C_LIKE.if, pln: ['println($1)$0', 'println'] },
    dart: { ...C_LIKE, fore: ['for (final ${1:item} in ${2:items}) {\n\t$0\n}', 'for in'], main: ['void main() {\n\t$0\n}', 'main'], stl: ['class ${1:Name} extends StatelessWidget {\n\tconst ${1:Name}({super.key});\n\n\t@override\n\tWidget build(BuildContext context) {\n\t\treturn $0;\n\t}\n}', 'StatelessWidget'] },
    cs: { ...C_LIKE, cw: ['Console.WriteLine($1);$0', 'Console.WriteLine'], fore: ['foreach (var ${1:item} in ${2:items})\n{\n\t$0\n}', 'foreach'], prop: ['public ${1:string} ${2:Name} { get; set; }$0', 'property'], ctor: ['public ${1:Name}($2)\n{\n\t$0\n}', 'constructor'], cl: ['public class ${1:Name}\n{\n\t$0\n}', 'class'], try: ['try\n{\n\t$1\n}\ncatch (${2:Exception} ${3:ex})\n{\n\t$0\n}', 'try / catch'] },
    c: { ...C_LIKE, inc: ['#include <${1:stdio.h}>$0', '#include'], main: ['int main(int argc, char *argv[]) {\n\t$0\n\treturn 0;\n}', 'main'], pf: ['printf("$1\\n"$2);$0', 'printf'] },
    cpp: { ...C_LIKE, inc: ['#include <${1:iostream}>$0', '#include'], main: ['int main() {\n\t$0\n\treturn 0;\n}', 'main'], cout: ['std::cout << $1 << std::endl;$0', 'cout'], fore: ['for (const auto& ${1:item} : ${2:items}) {\n\t$0\n}', 'for each'], cl: ['class ${1:Name} {\npublic:\n\t$0\n};', 'class'] },
    sh: { if: ['if [ $1 ]; then\n\t$0\nfi', 'if'], fore: ['for ${1:f} in ${2:*}; do\n\t$0\ndone', 'for'], wh: ['while $1; do\n\t$0\ndone', 'while'], fn: ['${1:name}() {\n\t$0\n}', 'function'], sb: ['#!/usr/bin/env bash\nset -euo pipefail\n\n$0', '#!'] },
    ps: { if: ['if ($1) {\n\t$0\n}', 'if'], fore: ['foreach (§${1:item} in §${2:items}) {\n\t$0\n}', 'foreach'], fn: ['function ${1:Verb-Name} {\n\tparam($2)\n\t$0\n}', 'function'], try: ['try {\n\t$1\n} catch {\n\t$0\n}', 'try / catch'] },
    sql: {
      sel: ['SELECT ${1:*}\nFROM ${2:table}\nWHERE $0', 'SELECT'], ins: ['INSERT INTO ${1:table} ($2)\nVALUES ($0);', 'INSERT'], upd: ['UPDATE ${1:table}\nSET $2\nWHERE $0;', 'UPDATE'], del: ['DELETE FROM ${1:table}\nWHERE $0;', 'DELETE'],
      lj: ['LEFT JOIN ${1:table} ${2:t} ON ${2:t}.${3:id} = $0', 'LEFT JOIN'], ij: ['INNER JOIN ${1:table} ${2:t} ON ${2:t}.${3:id} = $0', 'INNER JOIN'], crt: ['CREATE TABLE ${1:name} (\n\tid INT PRIMARY KEY,\n\t$0\n);', 'CREATE TABLE'],
    },
    html: {
      doc: ['<!DOCTYPE html>\n<html lang="${1:tr}">\n<head>\n\t<meta charset="UTF-8">\n\t<meta name="viewport" content="width=device-width, initial-scale=1.0">\n\t<title>${2:Document}</title>\n</head>\n<body>\n\t$0\n</body>\n</html>', 'HTML5'],
      'link:css': ['<link rel="stylesheet" href="${1:style.css}">$0', 'stylesheet'], 'script:src': ['<script src="$1"></script>$0', 'script src'], btn: ['<button type="button"$1>$0</button>', 'button'],
      'input:text': ['<input type="text" name="$1" id="$1">$0', 'input text'], 'input:hidden': ['<input type="hidden" name="$1" value="$2">$0', 'input hidden'], 'input:checkbox': ['<input type="checkbox" name="$1" id="$1">$0', 'input checkbox'], 'form:post': ['<form action="$1" method="post">\n\t$0\n</form>', 'form post'],
      'a:blank': ['<a href="https://$1" target="_blank" rel="noopener">$0</a>', 'a _blank'], php: ['<?php $0 ?>', '<?php'], phe: ['<?= $0 ?>', '<?='],
    },
    css: {
      df: ['display: flex;', ''], dg: ['display: grid;', ''], dn: ['display: none;', ''], db: ['display: block;', ''], dib: ['display: inline-block;', ''], posa: ['position: absolute;', ''], posr: ['position: relative;', ''], posf: ['position: fixed;', ''], poss: ['position: sticky;', ''],
      aic: ['align-items: center;', ''], jcc: ['justify-content: center;', ''], jcsb: ['justify-content: space-between;', ''], fdc: ['flex-direction: column;', ''], fww: ['flex-wrap: wrap;', ''], tac: ['text-align: center;', ''], fwb: ['font-weight: bold;', ''], bxsh: ['box-shadow: ${1:0 2px 8px} ${2:rgba(0, 0, 0, .2)};$0', 'box-shadow'],
      ovh: ['overflow: hidden;', ''], curp: ['cursor: pointer;', ''], bxz: ['box-sizing: border-box;', ''], trs: ['transition: ${1:all} ${2:.2s};$0', 'transition'], med: ['@media (max-width: ${1:768px}) {\n\t$0\n}', '@media'], gtc: ['grid-template-columns: ${1:repeat(2, 1fr)};$0', 'grid-template-columns'],
    },
  };
  TPL.html['!'] = TPL.html['html:5'] = TPL.html.doc;
  const DOC_LANGS = new Set(['js', 'ts', 'php', 'py', 'java', 'kt', 'dart', 'cs', 'c', 'cpp', 'go', 'rs']);
  // m10 -> margin: 10px; (Emmet's short names)
  const CSS_NUM = { m: 'margin', mt: 'margin-top', mr: 'margin-right', mb: 'margin-bottom', ml: 'margin-left', p: 'padding', pt: 'padding-top', pr: 'padding-right', pb: 'padding-bottom', pl: 'padding-left', w: 'width', h: 'height', maw: 'max-width', mah: 'max-height', miw: 'min-width', mih: 'min-height', t: 'top', r: 'right', b: 'bottom', l: 'left', fz: 'font-size', lh: 'line-height', fw: 'font-weight', bdrs: 'border-radius', z: 'z-index', op: 'opacity', g: 'gap', fx: 'flex' };
  const UNITLESS = new Set(['line-height', 'font-weight', 'z-index', 'opacity', 'flex']);

  /* ---------------- language words ---------------- */
  const KW = {
    js: words('async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield Array Boolean Date Error JSON Map Math Number Object Promise RegExp Set String Symbol WeakMap console document window globalThis localStorage sessionStorage navigator location fetch setTimeout setInterval clearTimeout clearInterval parseInt parseFloat isNaN encodeURIComponent decodeURIComponent requestAnimationFrame structuredClone module require exports process'),
    php: words('abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enum extends false final finally fn for foreach function global if implements include include_once instanceof insteadof interface isset list match namespace new null or private protected public readonly require require_once return self static string switch this throw trait true try unset use var while yield int float bool void mixed never iterable object parent __DIR__ __FILE__ __LINE__ __CLASS__ __FUNCTION__ __METHOD__ __NAMESPACE__ PHP_EOL PDO PDOException DateTime DateTimeImmutable Exception Throwable RuntimeException InvalidArgumentException ArrayAccess Countable Closure Generator'),
    py: words('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield self cls abs all any bool bytes callable dict dir enumerate filter float format frozenset getattr hasattr input int isinstance issubclass iter len list map max min next object open ord print property range repr reversed round set setattr slice sorted staticmethod classmethod str sum super tuple type zip Exception ValueError TypeError KeyError IndexError RuntimeError __init__ __name__ __str__'),
    go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var append cap close copy delete len make new panic print println recover true false nil iota string int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 float32 float64 bool byte rune error any'),
    rs: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while String Vec Option Some None Result Ok Err Box Rc Arc HashMap println format vec panic assert assert_eq usize isize u8 u16 u32 u64 i8 i16 i32 i64 f32 f64 bool char str'),
    java: words('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new null package private protected public record return short static strictfp super switch synchronized this throw throws transient true false try var void volatile while String Integer Long Double Boolean Object List ArrayList Map HashMap Set HashSet Optional Stream Collectors System Math Exception RuntimeException Override'),
    kt: words('abstract as break by class companion const constructor continue crossinline data do else enum false final finally for fun if import in infix init inline inner interface internal is lateinit null object open operator out override package private protected public return sealed super suspend this throw true try typealias val var vararg when where while String Int Long Double Float Boolean List Map Set MutableList Unit Any listOf mutableListOf mapOf println'),
    dart: words('abstract as assert async await break case catch class const continue default do dynamic else enum export extends extension external factory false final finally for get if implements import in is late library mixin new null on operator part required rethrow return set static super switch sync this throw true try typedef var void while with yield String int double bool num List Map Set Future Stream Widget BuildContext State override'),
    cs: words('abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach get if implicit in int interface internal is lock long namespace new null object operator out override params partial private protected public readonly record ref return sbyte sealed set short sizeof static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile when where while yield Console String List Dictionary Task IEnumerable Exception DateTime Guid'),
    c: words('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while NULL size_t uint8_t uint16_t uint32_t uint64_t int32_t int64_t printf scanf malloc calloc realloc free memcpy memset strlen strcmp strcpy strncpy fopen fclose fprintf include define ifdef ifndef endif'),
    sh: words('if then else elif fi case esac for while until do done in function select return exit break continue echo printf read export local source set unset shift trap test cd pwd ls cp mv rm mkdir rmdir touch cat grep sed awk find xargs sort uniq head tail cut tr wc chmod chown curl wget tar gzip ssh scp sudo systemctl'),
    ps: words('begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using while Get-ChildItem Get-Content Set-Content Get-Item New-Item Remove-Item Copy-Item Move-Item Test-Path Join-Path Write-Host Write-Output Where-Object ForEach-Object Select-Object Sort-Object Get-Process Stop-Process Get-Service Start-Service Invoke-WebRequest Invoke-RestMethod ConvertTo-Json ConvertFrom-Json'),
    sql: words('SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP INDEX VIEW PROCEDURE FUNCTION TRIGGER DATABASE JOIN LEFT RIGHT INNER OUTER FULL CROSS ON AS AND OR NOT NULL IS IN EXISTS BETWEEN LIKE ORDER BY GROUP HAVING LIMIT OFFSET TOP UNION ALL DISTINCT CASE WHEN THEN ELSE END COUNT SUM AVG MIN MAX COALESCE CAST CONVERT PRIMARY KEY FOREIGN REFERENCES DEFAULT UNIQUE CHECK CONSTRAINT ASC DESC BEGIN COMMIT ROLLBACK TRANSACTION INT BIGINT VARCHAR NVARCHAR TEXT DATE DATETIME TIMESTAMP DECIMAL BOOLEAN'),
  };
  KW.ts = [...KW.js, ...words('abstract any as asserts bigint boolean declare enum implements infer interface is keyof namespace never number object private protected public readonly satisfies string type unknown Partial Required Readonly Record Pick Omit Exclude Extract ReturnType')];
  KW.cpp = [...KW.c, ...words('bool catch class constexpr const_cast delete dynamic_cast explicit export false friend mutable namespace new noexcept nullptr operator override private protected public reinterpret_cast static_cast template this throw true try typename using virtual std string vector map set unordered_map unique_ptr shared_ptr make_unique make_shared cout cin endl')];
  const PHP_FN = words(R`array_chunk array_column array_combine array_diff array_diff_key array_fill array_filter array_flip array_intersect array_intersect_key array_key_exists array_key_first array_key_last array_keys array_map array_merge array_merge_recursive array_pad array_pop array_product array_push array_rand array_reduce array_replace array_reverse array_search array_shift array_slice array_splice array_sum array_unique array_unshift array_values array_walk arsort asort count current end explode extract implode in_array is_array krsort ksort natsort next prev range reset rsort shuffle sort uasort uksort usort compact
    addslashes chr chunk_split html_entity_decode htmlentities htmlspecialchars htmlspecialchars_decode lcfirst ltrim nl2br number_format ord parse_str printf rtrim similar_text sprintf str_contains str_ends_with str_ireplace str_pad str_repeat str_replace str_split str_starts_with str_word_count strcasecmp strcmp strip_tags stripos stripslashes stristr strlen strncmp strpos strrchr strrev strripos strrpos strstr strtok strtolower strtoupper strtr substr substr_count substr_replace trim ucfirst ucwords wordwrap vsprintf
    mb_convert_case mb_convert_encoding mb_detect_encoding mb_internal_encoding mb_str_split mb_stripos mb_strlen mb_strpos mb_strtolower mb_strtoupper mb_substr iconv
    preg_match preg_match_all preg_quote preg_replace preg_replace_callback preg_split
    abs ceil floor round max min pow sqrt rand mt_rand random_int random_bytes intdiv fmod is_nan pi
    date time mktime strtotime microtime checkdate date_default_timezone_set date_default_timezone_get gmdate hrtime usleep sleep
    basename dirname file file_exists file_get_contents file_put_contents fclose feof fgets fgetcsv filemtime filesize fopen fputcsv fread fwrite glob is_dir is_file is_readable is_writable mkdir move_uploaded_file opendir pathinfo readdir readfile realpath rename rmdir scandir tempnam touch unlink sys_get_temp_dir
    json_decode json_encode json_last_error json_last_error_msg serialize unserialize base64_decode base64_encode bin2hex crc32 hash hash_hmac md5 sha1 password_hash password_verify openssl_encrypt openssl_decrypt urlencode urldecode rawurlencode http_build_query parse_url uniqid
    call_user_func call_user_func_array class_exists function_exists get_class get_object_vars method_exists property_exists is_a is_subclass_of spl_autoload_register iterator_to_array
    boolval floatval intval strval gettype settype is_bool is_callable is_float is_int is_null is_numeric is_object is_string var_dump var_export print_r debug_backtrace
    define defined constant die exit error_log error_reporting ini_get ini_set set_error_handler set_exception_handler trigger_error memory_get_usage memory_get_peak_usage set_time_limit phpversion php_sapi_name getenv
    header headers_sent http_response_code setcookie session_destroy session_id session_regenerate_id session_start filter_input filter_var ob_get_clean ob_start ob_end_clean mail
    curl_close curl_error curl_exec curl_getinfo curl_init curl_setopt curl_setopt_array mysqli_connect mysqli_query mysqli_fetch_assoc mysqli_real_escape_string mysqli_error`);
  const CSS_VAL = {
    display: 'block inline inline-block flex inline-flex grid inline-grid none contents table', position: 'static relative absolute fixed sticky', overflow: 'visible hidden scroll auto clip', 'overflow-x': 'visible hidden scroll auto', 'overflow-y': 'visible hidden scroll auto',
    'align-items': 'stretch center flex-start flex-end baseline start end', 'align-self': 'auto stretch center flex-start flex-end', 'justify-content': 'flex-start center flex-end space-between space-around space-evenly', 'flex-direction': 'row column row-reverse column-reverse', 'flex-wrap': 'nowrap wrap wrap-reverse',
    'text-align': 'left center right justify start end', 'text-transform': 'none uppercase lowercase capitalize', 'text-decoration': 'none underline line-through', 'font-weight': 'normal bold 300 400 500 600 700', 'font-style': 'normal italic', 'white-space': 'normal nowrap pre pre-wrap pre-line',
    cursor: 'pointer default text move not-allowed grab wait help', visibility: 'visible hidden', 'box-sizing': 'border-box content-box', 'object-fit': 'cover contain fill none', 'background-size': 'cover contain auto', 'background-repeat': 'no-repeat repeat repeat-x repeat-y', float: 'left right none', 'pointer-events': 'none auto', 'user-select': 'none text all auto', 'vertical-align': 'middle top bottom baseline', 'border-style': 'solid dashed dotted none',
  };
  const TAGS = words('a abbr address article aside audio b blockquote body br button canvas caption cite code col colgroup datalist dd details dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html i iframe img input kbd label legend li link main map mark meta meter nav noscript object ol optgroup option output p picture pre progress q s samp script section select small source span strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr u ul var video wbr path');
  const TAGSET = new Set(TAGS);
  const VOID = new Set(words('area base br col embed hr img input link meta source track wbr'));
  const INLINE = new Set(words('a abbr b code em i kbd label mark q s small span strong sub sup u time button input img select textarea'));
  const ATTRS = words('class id style title hidden tabindex lang data- aria-label aria-hidden role onclick');
  const TAG_ATTR = { a: 'href target rel download', img: 'src alt width height loading srcset', input: 'type name value placeholder required disabled readonly checked min max step maxlength pattern autocomplete autofocus multiple accept', button: 'type name value disabled', form: 'action method enctype novalidate autocomplete', script: 'src type defer async', link: 'rel href type media', meta: 'name content charset http-equiv', label: 'for', select: 'name required multiple disabled', option: 'value selected disabled', textarea: 'name rows cols placeholder required maxlength', td: 'colspan rowspan', th: 'colspan rowspan scope', iframe: 'src width height allow sandbox loading', video: 'src controls autoplay loop muted poster', audio: 'src controls autoplay loop', source: 'src type srcset media' };

  /* ---------------- inserting a template, moving between its fields ---------------- */
  // -> { text, fields: Map n -> [[start, end]…] } (offsets in text)
  function parse(src, indent, unit) {
    let text = ''; const fields = new Map();
    const add = (n, s) => { if (!fields.has(n)) fields.set(n, []); fields.get(n).push([text.length, text.length + s.length]); text += s; };
    const first = {};
    for (const m of src.matchAll(/\$\{(\d+)(?::([^}]*))?\}|\$(\d+)|\n|\t|§|[^$§\n\t]+|\$/g)) {
      const t = m[0];
      if (m[1] || m[3]) { const n = +(m[1] || m[3]); if (m[2] != null && first[n] == null) first[n] = m[2].replace(/§/g, '$'); add(n, first[n] || ''); }
      else text += t === '\n' ? '\n' + indent : t === '\t' ? unit : t === '§' ? '$' : t;
    }
    return { text, fields };
  }
  const unitOf = cm => (cm.getOption('indentWithTabs') ? '\t' : ' '.repeat(cm.getOption('indentUnit')));
  function insert(cm, from, to, src) {
    endSession(cm);
    const indent = /^\s*/.exec(cm.getLine(from.line))[0].slice(0, from.ch);
    const { text, fields } = parse(src, indent, unitOf(cm));
    cm.operation(() => {
      cm.replaceRange(text, from, to, '+template');
      const base = cm.indexFromPos(from), at = i => cm.posFromIndex(base + i);
      const order = [...fields.keys()].filter(n => n).sort((a, b) => a - b);
      const mark = r => cm.markText(at(r[0]), at(r[1]), { inclusiveLeft: true, inclusiveRight: true, clearWhenEmpty: false, className: 'edc-field' });
      const s = { fields: order.map(n => fields.get(n).map(mark)), i: -1, end: null };
      const e = fields.has(0) ? fields.get(0)[0] : [text.length, text.length];
      s.end = cm.setBookmark(at(e[0]), { insertLeft: false });
      cm.state.edc.session = s;
      go(cm, 1);
    });
    cm.scrollIntoView(null, 40);
  }
  function go(cm, d) {
    const s = cm.state.edc.session; if (!s) return false;
    const i = s.i + d;
    if (i < 0) return true;
    if (i >= s.fields.length) { const e = s.end.find(); endSession(cm); if (e) cm.setCursor(e); return true; }
    const rs = s.fields[i].map(m => m.find()).filter(Boolean);
    if (!rs.length) { s.i = i; return go(cm, d); }
    s.i = i; s.moving = true;
    cm.setSelections(rs.map(r => ({ anchor: r.from, head: r.to })), 0);
    s.moving = false;
    return true;
  }
  function endSession(cm) {
    const s = cm.state.edc && cm.state.edc.session; if (!s) return;
    cm.state.edc.session = null;
    s.fields.forEach(l => l.forEach(m => m.clear())); s.end.clear();
  }
  // the cursor went somewhere else: the fields are done
  function watchCursor(cm) {
    const s = cm.state.edc.session; if (!s || s.moving || s.i < 0) return;
    const p = cm.getCursor(), c = CodeMirror.cmpPos;
    if (!s.fields.some(l => l.some(m => { const r = m.find(); return r && c(p, r.from) >= 0 && c(p, r.to) <= 0; }))) endSession(cm);
  }

  /* ---------------- doc blocks: "doc" + Tab, or Enter after "/**" ---------------- */
  // the declaration below the line: { params: [{ name, type }], ret, isVoid, name } or null
  function signature(cm, line, lang) {
    let l = line + 1;
    while (l < cm.lineCount() && /^\s*($|#\[|@\w)/.test(cm.getLine(l))) l++;
    if (l >= cm.lineCount() || l > line + 6) return null;
    let text = '';
    for (let i = l; i < Math.min(l + 12, cm.lineCount()); i++) { text += cm.getLine(i) + '\n'; const o = (text.match(/\(/g) || []).length; if (o && o <= (text.match(/\)/g) || []).length && /[{;:=>]\s*\n/.test(text)) break; }
    const pats = {
      php: /^\s*(?:(?:public|private|protected|static|final|abstract|readonly)\s+)*function\s*&?\s*(\w*)\s*\(([\s\S]*?)\)\s*(?::\s*([?\w\\|&]+))?\s*[{;]/,
      py: /^\s*(?:async\s+)?def\s+(\w+)\s*\(([\s\S]*?)\)\s*(?:->\s*([^:]+))?:/, go: /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)\s*\(([\s\S]*?)\)\s*([^{]*)\{/, rs: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)[^(]*\(([\s\S]*?)\)\s*(?:->\s*([^{]+))?\{/,
      kt: /^\s*(?:\w+\s+)*fun\s+(?:<[^>]*>\s*)?([\w.]+)\s*\(([\s\S]*?)\)\s*(?::\s*([\w<>?, ]+))?/,
    };
    const js = [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w*)\s*(?:<[^>]*>)?\(([\s\S]*?)\)\s*(?::\s*([^{]+))?\{/, /^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)[^=]*=\s*(?:async\s*)?(?:function\s*\w*\s*)?\(([\s\S]*?)\)\s*(?::\s*([^={]+))?(?:=>|\{)/, /^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(\w+)\s*()=>/, /^\s*(?:(?:public|private|protected|static|async|override|get|set)\s+)*\*?(?!if\b|for\b|while\b|switch\b|catch\b)(#?\w+)\s*(?:<[^>]*>)?\(([\s\S]*?)\)\s*(?::\s*([^{]+))?\{/];
    const typed = /^\s*(?!return\b|new\b|else\b|if\b|for\b|while\b)(?:[\w@]+\s+)*?([\w<>[\],.?*&: ]+?)\s+[*&]*(\w+)\s*\(([\s\S]*?)\)\s*[^;{]*[{;]?/;
    let m = null, args = '', ret = '';
    if (pats[lang]) { m = pats[lang].exec(text); if (m) { args = m[2]; ret = m[3] || ''; } }
    else if (lang === 'js' || lang === 'ts') { for (const r of js) { m = r.exec(text); if (m) { args = m[2]; ret = m[3] || ''; break; } } }
    else { m = typed.exec(text); if (m) { args = m[3]; ret = m[1].trim().split(/\s+/).pop(); m = [0, m[2]]; } }
    if (!m) return null;
    const list = []; let depth = 0, cur = '';
    for (const ch of args + ',') { if (ch === ',' && !depth) { if (cur.trim()) list.push(cur.trim()); cur = ''; continue; } if ('([{<'.includes(ch)) depth++; else if (')]}>'.includes(ch)) depth--; cur += ch; }
    const params = list.map(a => {
      a = a.replace(/\s+/g, ' ');
      const def = /=\s*([^=]+)$/.exec(a), bare = a.replace(/\s*=[^=>].*$/, '');
      const guess = def ? (/^['"`]/.test(def[1]) ? 'string' : /^-?\d+\.\d/.test(def[1]) ? (lang === 'php' ? 'float' : 'number') : /^-?\d/.test(def[1]) ? (lang === 'php' ? 'int' : 'number') : /^(true|false)/i.test(def[1]) ? (lang === 'php' ? 'bool' : 'boolean') : /^\[/.test(def[1]) ? (lang === 'php' ? 'array' : 'Array') : /^\{/.test(def[1]) ? 'Object' : '') : '';
      let x;
      if (lang === 'php') { x = /(?:(?:public|private|protected|readonly)\s+)*([?\w\\|&]*?)\s*&?(?:\.\.\.)?(\$\w+)/.exec(a); return x && { name: x[2], type: x[1] || guess }; }
      if (/^(js|ts|py|kt|rs)$/.test(lang)) { x = /^(?:\.\.\.|\*{0,2}|mut |vararg |val |var )?(\w+)\??\s*(?::\s*(.+))?$/.exec(bare); if (!x) return /^[{[]/.test(bare) ? { name: 'options', type: 'Object' } : null; return /^(self|cls)$/.test(x[1]) ? null : { name: x[1], type: x[2] || guess }; }
      if (lang === 'go') { x = /^(\w+)\s*(.*)$/.exec(bare); return x && { name: x[1], type: x[2] }; }
      x = /^(.*?)[\s*&]+(\w+)(?:\[\])?$/.exec(bare); return x && { name: x[2], type: x[1] };
    }).filter(Boolean);
    const body = []; // does it return something? (its own lines, by indentation)
    const ind = /^\s*/.exec(cm.getLine(l))[0].length;
    for (let i = l + 1; i < Math.min(cm.lineCount(), l + 400); i++) { const t = cm.getLine(i); if (t.trim() && /^\s*/.exec(t)[0].length <= ind && !/^\s*[{)]/.test(t)) break; body.push(t); }
    return { name: m[1], params, ret: ret.trim(), returns: body.some(t => /^\s*return\s+[^;\s]/.test(t) || /[{;)]\s*return\s+[^;\s]/.test(t)) };
  }
  const lit = s => String(s).replace(/§/g, '').replace(/\$/g, '§').replace(/[{}]/g, ''); // text inside a template field
  // the block's template (without the leading indentation), for the declaration under `line`
  function docTemplate(cm, line, lang) {
    const s = signature(cm, line, lang); let n = 1;
    const f = v => `\${${n++}:${lit(v)}}`;
    if (lang === 'cs') return ['/// <summary>', '/// $' + n++, '/// </summary>', ...(s ? s.params.map(p => `/// <param name="${p.name}">$${n++}</param>`) : []), ...(s && s.ret && s.ret !== 'void' ? [`/// <returns>$${n++}</returns>`] : [])].join('\n') + '$0';
    if (lang === 'go') return `// ${s ? s.name : ''} $1$0`;
    if (lang === 'rs') return '/// $1$0';
    if (lang === 'py') return null;
    const isVoid = s && /^(void|Unit|never)$/.test(s.ret), ts = lang === 'ts';
    const L = ['/**', ' * $' + n++];
    if (s && (s.params.length || s.ret || s.returns || s.name)) {
      const tail = [];
      for (const p of s.params) {
        if (lang === 'php') tail.push(` * @param ${f(p.type || 'mixed')} ${lit(p.name)}`);
        else if (lang === 'js') tail.push(` * @param {${''}${f(p.type || '*')}} ${p.name} $${n++}`);
        else tail.push(` * @param ${p.name} $${n++}`);
      }
      if (s.name !== '__construct' && s.name !== 'constructor') {
        if (lang === 'php') tail.push(` * @return ${f(s.ret || (s.returns ? 'mixed' : 'void'))}`);
        else if (lang === 'js') { if (s.returns) tail.push(` * @returns {${f('*')}} $${n++}`); }
        else if (s.ret ? !isVoid : ts && s.returns) tail.push(` * @${ts ? 'returns' : 'return'} $${n++}`);
      }
      if (tail.length) L.push(' *', ...tail);
    }
    L.push(' */$0');
    return L.join('\n');
  }
  // from / to: what the block replaces ("doc" or "/**")
  function insertDoc(cm, from, to, lang) {
    if (lang === 'py') {
      // the docstring belongs inside the function: put it under the def line above, or below
      insert(cm, from, to, '"""$1"""$0');
      return;
    }
    insert(cm, from, to, docTemplate(cm, from.line, lang));
  }

  /* ---------------- Emmet: ul>li.item$*3>a[href=#]{text} ---------------- */
  function emmet(src) {
    let i = 0, field = 1;
    const at = c => src[i] === c;
    function group(parent) { // siblings
      const out = [];
      while (i < src.length && !at(')')) {
        const el = item(parent); if (!el) return null;
        out.push(el);
        if (at('>')) { i++; let last = el.group ? el.kids[el.kids.length - 1] : el; if (!last) return null; const k = group(last.tag); if (!k) return null; last.kids.push(...k.list); if (k.up > 0) { if (k.up > 1) return { list: out, up: k.up - 1 }; if (i >= src.length) return null; continue; } return { list: out, up: 0 }; }
        if (at('+')) { i++; if (i >= src.length) return null; continue; }
        if (at('^')) { let up = 0; while (at('^')) { up++; i++; } if (i >= src.length) return null; return { list: out, up }; }
        break;
      }
      return out.length ? { list: out, up: 0 } : null;
    }
    const IMPLIED = { ul: 'li', ol: 'li', table: 'tr', tbody: 'tr', thead: 'tr', tr: 'td', select: 'option', datalist: 'option', em: 'span', span: 'span', p: 'span', a: 'span' };
    function item(parent) {
      const e = { tag: '', id: '', cls: [], attrs: [], text: null, kids: [], n: 1, group: false };
      if (at('(')) { i++; const g = group(parent); if (!g || !at(')')) return null; i++; e.group = true; e.kids = g.list; }
      else {
        const m = /^[a-zA-Z][\w:-]*/.exec(src.slice(i)); if (m) { e.tag = m[0]; i += m[0].length; }
        for (;;) {
          let x;
          if ((x = /^\.([\w$-]+)/.exec(src.slice(i)))) e.cls.push(x[1]);
          else if ((x = /^#([\w$-]+)/.exec(src.slice(i)))) e.id = x[1];
          else if ((x = /^\[([^\]]*)\]/.exec(src.slice(i)))) for (const a of x[1].matchAll(/([\w:@.-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"']*)))?/g)) e.attrs.push([a[1], a[2] ?? a[3] ?? a[4] ?? '']);
          else if ((x = /^\{([^}]*)\}/.exec(src.slice(i)))) e.text = x[1];
          else break;
          i += x[0].length;
        }
        if (!e.tag) { if (!e.id && !e.cls.length && !e.attrs.length && e.text == null) return null; if (e.id || e.cls.length || e.attrs.length) e.tag = IMPLIED[parent] || 'div'; }
      }
      const r = /^\*(\d+)/.exec(src.slice(i)); if (r) { e.n = Math.min(200, +r[1]); i += r[0].length; }
      return e;
    }
    const g = group(''); if (!g || i !== src.length) return null;
    const num = (s, k) => s.replace(/\$+/g, d => String(k).padStart(d.length, '0'));
    const safe = s => s.replace(/\$/g, '§');
    const DEF = { a: [['href', '']], img: [['src', ''], ['alt', '']], input: [['type', 'text'], ['name', '']], link: [['rel', 'stylesheet'], ['href', '']], form: [['action', '']], label: [['for', '']], select: [['name', '']], textarea: [['name', '']], iframe: [['src', '']], option: [['value', '']], button: [] };
    const fld = v => (v ? safe(v) : '$' + field++);
    function out(e, ind, k0) {
      const L = [];
      for (let k = 1; k <= e.n; k++) {
        const c = e.n > 1 ? k : k0;
        if (e.group) { for (const x of e.kids) L.push(...out(x, ind, c)); continue; }
        if (!e.tag) { L.push(ind + safe(num(e.text, c))); continue; }
        const at2 = [];
        if (e.id) at2.push(['id', num(e.id, c)]);
        if (e.cls.length) at2.push(['class', num(e.cls.join(' '), c)]);
        for (const d of DEF[e.tag] || []) if (!e.attrs.some(a => a[0] === d[0])) at2.push(d);
        for (const a of e.attrs) at2.push([a[0], num(a[1], c)]);
        const open = `<${e.tag}${at2.map(([n, v]) => ` ${n}="${fld(v)}"`).join('')}>`;
        if (VOID.has(e.tag)) { L.push(ind + open); continue; }
        const text = e.text != null ? safe(num(e.text, c)) : '';
        const inline = e.kids.length && e.kids.every(x => !x.group && x.n === 1 && !x.kids.length && (!x.tag || INLINE.has(x.tag)));
        if (!e.kids.length) L.push(ind + open + (text || '$' + field++) + `</${e.tag}>`);
        else if (inline) L.push(ind + open + text + e.kids.map(x => out(x, '', c).join('')).join('') + `</${e.tag}>`);
        else { L.push(ind + open + text); for (const x of e.kids) L.push(...out(x, ind + '\t', c)); L.push(ind + `</${e.tag}>`); }
      }
      return L;
    }
    // a lone word is only an abbreviation when it is a tag (or a custom element)
    const bare = /^[a-zA-Z][\w:-]*$/.test(src);
    if (bare && !TAGSET.has(src) && !/^[a-z]+-[\w-]+$/.test(src)) return null;
    return g.list.flatMap(e => out(e, '', 1)).join('\n') + '$0';
  }
  function emmetBefore(cm, pos) {
    const s = cm.getLine(pos.line).slice(0, pos.ch);
    let i = s.length, close = '';
    while (i > 0) {
      const c = s[i - 1];
      if (close) { if (c === close) close = ''; i--; continue; }
      if (c === ']') close = '['; else if (c === '}') close = '{';
      else if (/\s|<|"|'/.test(c)) break;
      else if (c === '>' && /<[^<>]*>$/.test(s.slice(0, i))) break; // the end of a real tag
      i--;
    }
    return { text: s.slice(i), from: Pos(pos.line, i) };
  }

  /* ---------------- what Tab would expand here ---------------- */
  function expansion(cm) {
    if (cm.somethingSelected() || cm.listSelections().length > 1) return null;
    const pos = cm.getCursor(), lang = langAt(cm, pos), tpl = TPL[lang];
    const type = cm.getTokenTypeAt(pos) || '';
    if (/comment|string/.test(type) && lang !== 'html') return null;
    const before = cm.getLine(pos.line).slice(0, pos.ch);
    if (lang === 'html') {
      if (/<[^<>]*$/.test(before) && !/<\?[^>]*$/.test(before)) return null; // inside a tag
      const a = emmetBefore(cm, pos); if (!a.text) return null;
      if (Object.prototype.hasOwnProperty.call(tpl, a.text)) return { from: a.from, to: pos, run: () => insert(cm, a.from, pos, tpl[a.text][0]) };
      const t = emmet(a.text);
      return t && { from: a.from, to: pos, run: () => insert(cm, a.from, pos, t) };
    }
    const w = /[\w-]+$/.exec(before); if (!w) return null;
    const from = Pos(pos.line, pos.ch - w[0].length), prev = before[from.ch - 1] || '';
    if (/[.$>:\w]/.test(prev) && !(prev === ':' && lang !== 'css' && !/::$/.test(before.slice(0, from.ch)))) return null; // a member or variable name
    if (lang === 'css') {
      const n = /^([a-z]+)(-?\d+(?:\.\d+)?)$/.exec(w[0]), p = n && CSS_NUM[n[1]];
      if (p && !/:/.test(before.slice(0, from.ch).split(/[;{]/).pop())) return { from, to: pos, run: () => insert(cm, from, pos, `${p}: ${n[2]}${UNITLESS.has(p) || n[2] === '0' ? '' : 'px'};$0`) };
    }
    if (w[0] === 'doc' && DOC_LANGS.has(lang) && !before.slice(0, from.ch).trim()) return { from, to: pos, run: () => insertDoc(cm, from, pos, lang) };
    if (tpl && Object.prototype.hasOwnProperty.call(tpl, w[0])) return { from, to: pos, run: () => insert(cm, from, pos, tpl[w[0]][0]) };
    return null;
  }

  /* ---------------- names in the open files and in the project ---------------- */
  const cache = new WeakMap(); // doc -> { gen, words, members }
  function wordsOf(doc) {
    const g = doc.changeGeneration(), c = cache.get(doc);
    if (c && (c.gen === g || (c.big && Date.now() - c.at < 5000))) return c;
    const w = new Set(), m = new Set(); let size = 0;
    doc.eachLine(l => {
      size += l.text.length; if (size > 2e6 || l.text.length > 5000) return;
      for (const x of l.text.matchAll(/(->|::|\.|\$)?([\p{L}_][\p{L}\p{N}_]{2,60})/gu)) { if (x[1] === '$') w.add('$' + x[2]); else if (x[1]) m.add(x[2]); else w.add(x[2]); }
    });
    const r = { gen: g, words: w, members: m, big: size > 3e5, at: Date.now() };
    cache.set(doc, r); return r;
  }
  const SYM = { root: '', at: 0, list: [], busy: false };
  function symbols(root) {
    if (!root) return [];
    if ((SYM.root !== root || Date.now() - SYM.at > 120000) && !SYM.busy) {
      SYM.busy = true;
      if (SYM.root !== root) SYM.list = [];
      SYM.root = root;
      api.invoke('ide:symbols', root).then(l => { if (SYM.root === root) SYM.list = l; }, () => {}).finally(() => { SYM.at = Date.now(); SYM.busy = false; });
    }
    return SYM.list;
  }
  // languages whose names make sense in each other's files
  const FAMILY = { js: 'js', ts: 'js', php: 'php', py: 'py', go: 'go', rs: 'rs', java: 'jvm', kt: 'jvm', cs: 'cs', c: 'c', cpp: 'c', dart: 'dart' };

  /* ---------------- the list ---------------- */
  const KIND = { tpl: ['fa-bolt', 'k-tpl'], kw: ['fa-key', 'k-kw'], fn: ['fa-cube', 'k-fn'], class: ['fa-c', 'k-class'], const: ['fa-hashtag', 'k-const'], prop: ['fa-sliders', 'k-prop'], tag: ['fa-code', 'k-tag'], word: ['fa-font', 'k-word'] };
  function render(el, _d, it) {
    const [ic, cls] = KIND[it.kind] || KIND.word;
    const i = document.createElement('i'); i.className = 'fa-solid ' + ic + ' edc-k ' + cls;
    const b = document.createElement('span'); b.className = 'edc-n'; b.textContent = it.label;
    const h = document.createElement('small'); h.textContent = it.info || '';
    el.append(i, b, h);
  }
  // 0 exact, 1 prefix, 2 prefix in any case, 3 inside / initials (hWr -> hasWaitRow); -1 no
  function score(name, q) {
    if (!q) return 1;
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    const n = name.toLowerCase(), l = q.toLowerCase();
    if (n.startsWith(l)) return 2;
    if (q.length < 3) return -1;
    if (n.includes(l)) return 3;
    let i = 0; for (const ch of n) if (ch === l[i]) i++;
    return i === l.length && n[0] === l[0] ? 4 : -1;
  }
  function hint(cm) {
    const X = cm.state.edc, pos = cm.getCursor(), lang = langAt(cm, pos), before = cm.getLine(pos.line).slice(0, pos.ch);
    const list = [], seen = new Set();
    let q = '', from = pos;
    const add = (kind, label, o = {}) => {
      if (seen.has(label)) return;
      const s = score(label, q); if (s < 0 || (s === 0 && kind !== 'tpl' && !o.snip)) return;
      seen.add(label);
      list.push({ kind, label, s: s * 10 + (o.w || 5), info: o.info, text: label, render, hint: (c, d) => { if (o.run) o.run(d.from, c.getCursor()); else if (o.snip) insert(c, d.from, c.getCursor(), o.snip); else c.replaceRange(label, d.from, c.getCursor(), 'complete'); } });
    };
    const start = re => { q = (re.exec(before) || [''])[0]; from = Pos(pos.line, pos.ch - q.length); };
    const docs = () => { const own = cm.getDoc(), fam = FAMILY[lang]; return [own, ...X.o.docs().filter(d => d !== own && fam && d.getMode().name === own.getMode().name)]; };
    const templates = () => {
      const t = TPL[lang] || {};
      for (const k of Object.keys(t)) if (k.startsWith(q) && q) add('tpl', k, { info: t[k][1] || t[k][0], snip: t[k][0], w: 0 });
      if (q && 'doc'.startsWith(q) && DOC_LANGS.has(lang) && !before.slice(0, from.ch).trim()) add('tpl', 'doc', { info: '/** … */', w: 0, run: (a, b) => insertDoc(cm, a, b, lang) });
    };

    if (lang === 'html') {
      const tag = /<([\w-]*)$/.exec(before), inTag = /<([\w-]+)(?:\s+[^<>]*)?\s([\w:@-]*)$/.exec(before);
      if (tag) { start(/[\w-]*$/); for (const t of TAGS) add('tag', t, { w: 3 }); }
      else if (inTag && (before.slice(inTag.index).match(/"/g) || []).length % 2 === 0) {
        start(/[\w:@-]*$/);
        for (const a of words(TAG_ATTR[inTag[1].toLowerCase()] || 'class')) add('prop', a, { w: 2, snip: a + '="$1"$0' });
        for (const a of ATTRS) add('prop', a, { snip: a.endsWith('-') ? a + '$0' : a + '="$1"$0' });
      } else {
        start(/[\w:!-]*$/); templates();
        if (X.manual) { for (const t of TAGS) if (q) add('tag', t, { info: `<${t}>`, snip: emmet(t) }); for (const w of wordsOf(cm.getDoc()).words) add('word', w); }
      }
    } else if (lang === 'css') {
      const decl = before.split(/[;{]/).pop(), val = /^\s*([\w-]+)\s*:\s*(.*)$/.exec(decl), css = CodeMirror.resolveMode('text/css');
      start(/[\w@-]*$/);
      if (val && /\{|^\s/.test(before)) {
        for (const v of words(CSS_VAL[val[1]] || '')) add('const', v, { w: 1 });
        for (const w of wordsOf(cm.getDoc()).words) if (/color|background|border|shadow|fill|stroke/.test(val[1])) add('word', w, { w: 8 });
        if (/color|background|border|shadow|fill|stroke/.test(val[1])) for (const v of Object.keys(css.colorKeywords)) add('const', v);
        for (const v of ['inherit', 'initial', 'unset', 'auto', 'none', 'var()', 'calc()']) add('const', v, { w: 7 });
      } else {
        templates();
        for (const p of Object.keys(css.propertyKeywords)) add('prop', p, { w: 3, run: (a, b) => { insert(cm, a, b, p + ': $1;$0'); setTimeout(() => popup(cm, false), 0); } });
      }
      for (const m of cm.getValue().slice(0, 5e5).matchAll(/--[\w-]+/g)) if (q.startsWith('-')) add('word', m[0]);
    } else {
      const php = lang === 'php';
      start(php ? /\$?[\p{L}\p{N}_]*$/u : lang === 'ps' ? /\$?[\w-]*$/ : /[\p{L}_][\p{L}\p{N}_]*$/u);
      const pre = before.slice(0, from.ch), member = !q.startsWith('$') && (php ? /(->|::)$/.test(pre) : /[\w)\]]\??\.$/.test(pre) || (/^(cpp|rs)$/.test(lang) && /(->|::)$/.test(pre)));
      const syms = FAMILY[lang] ? symbols(X.o.root && X.o.root()).filter(s => s.f === FAMILY[lang]) : [];
      const call = (n, info, w, kind = 'fn') => add(kind, n, { info, w, snip: cm.getLine(pos.line)[pos.ch] === '(' ? n + '$0' : n + '($1)$0' });
      if (member) {
        for (const s of syms) if (s.k === 'm') call(s.n, s.p, 3);
        for (const d of docs()) for (const w of wordsOf(d).members) add('word', w, { w: 4 });
      } else {
        if (!q.startsWith('$')) {
          templates();
          for (const k of KW[lang] || []) add('kw', k, { w: 4 });
          if (php) for (const f of PHP_FN) call(f, 'PHP', 5);
          for (const s of syms) { if (s.k === 'f') call(s.n, s.p, 3); else if (s.k === 'c') add('class', s.n, { info: s.p, w: 3 }); else if (s.k === 'v') add('const', s.n, { info: s.p, w: 4 }); }
        }
        const vars = php && q.startsWith('$');
        if (vars) for (const v of ['$this', '$_GET', '$_POST', '$_SESSION', '$_SERVER', '$_FILES', '$_COOKIE', '$_REQUEST']) add('const', v, { w: 6 });
        for (const d of docs()) for (const w of wordsOf(d).words) if (!php || w.startsWith('$') === vars) add('word', w, { w: d === cm.getDoc() ? 2 : 6 });
      }
    }
    list.sort((a, b) => a.s - b.s || a.label.length - b.label.length || (a.label < b.label ? -1 : 1));
    const data = { list: list.slice(0, 80), from, to: pos };
    CodeMirror.on(data, 'select', it => { X.sel = data.list.indexOf(it); });
    X.sel = 0;
    return data;
  }
  function popup(cm, manual) {
    const X = cm.state.edc; X.manual = !!manual;
    cm.showHint({
      hint, completeSingle: false, alignWithWord: true, closeCharacters: /[\s()[\]{};,<>=+*/|&^%~`"'\\]/,
      extraKeys: {
        // the abbreviation just typed wins over the list, unless another entry was chosen with the arrows
        Tab: (c, h) => { const e = X.sel === 0 && expansion(c); if (e) { h.close(); e.run(); } else h.pick(); },
        Enter: (_c, h) => h.pick(),
      },
    });
  }
  function onInput(cm, ch) {
    const X = cm.state.edc;
    if (X.off || cm.state.completionActive || ch.origin !== '+input' || cm.listSelections().length > 1) return;
    const t = ch.text.join('\n'); if (t.length !== 1) return;
    const pos = cm.getCursor(), lang = langAt(cm, pos); if (lang === 'text' || lang === 'json' || lang === 'xml') return;
    const before = cm.getLine(pos.line).slice(0, pos.ch), type = cm.getTokenTypeAt(pos) || '';
    if (/comment/.test(type) || (/string/.test(type) && lang !== 'css')) return;
    const go2 = lang === 'html' ? (t === '<' && !/\?$/.test(before)) || /<[\w-]+(\s[^<>]*)?\s[\w-]*$/.test(before) && t !== '"' || /[\w-]{2}$/.test(before)
      : lang === 'css' ? /[\w-]{2}$/.test(before) || /:\s*[\w-]?$/.test(before.split(/[;{]/).pop()) && /^\s*[\w-]+:/.test(before.split(/[;{]/).pop())
        : /(^|[^\p{L}\p{N}_$])[\p{L}_][\p{L}\p{N}_]+$/u.test(before) || /\$[\p{L}_]*$/u.test(before) && lang === 'php' || (lang === 'php' ? /(->|::)\w*$/.test(before) : /[\p{L}_)\]]\.\w*$/u.test(before));
    if (go2) popup(cm, false);
  }

  /* ---------------- for the editors ---------------- */
  window.EdComplete = {
    // o: { file(): path, docs(): other open documents, root(): the project's folder (optional) }
    attach(cm, o) {
      cm.state.edc = { o, session: null, sel: 0, manual: false };
      cm.on('inputRead', onInput);
      cm.on('cursorActivity', watchCursor);
      cm.on('swapDoc', () => { cm.state.edc.session = null; if (cm.state.completionActive) cm.closeHint(); });
      cm.addKeyMap({
        'Ctrl-Space': c => popup(c, true),
        Esc: c => { if (!c.state.edc.session) return CodeMirror.Pass; endSession(c); },
        Enter: c => {
          const p = c.getCursor(), lang = langAt(c, p), before = c.getLine(p.line).slice(0, p.ch);
          if (c.somethingSelected() || !/^\s*\/\*\*$/.test(before) || !/^(js|ts|php|java|kt|dart|c|cpp)$/.test(lang)) return CodeMirror.Pass;
          insertDoc(c, Pos(p.line, before.length - 3), Pos(p.line, c.getLine(p.line).length), lang); // autoCloseBrackets may have left "*/"
        },
      });
    },
    // true when Tab was used up: the next field, or an abbreviation was expanded
    tab(cm) {
      if (!cm.state.edc) return false;
      if (cm.state.edc.session) return go(cm, 1);
      const e = expansion(cm); if (!e) return false;
      e.run(); return true;
    },
    tabBack(cm) { return !!(cm.state.edc && cm.state.edc.session) && go(cm, -1); },
    popup, _emmet: emmet,
  };
})();
