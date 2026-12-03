// Chat filter tests (rashed 2026-12-03): links + profanity blocked,
// innocent look-alikes allowed.
const { chatBlocked } = require("./chatfilter");
let pass = 0, fail = 0;
function expect(text, want) {
  const got = chatBlocked(text);
  const ok = want === null ? got === null : got === want;
  if (ok) pass++; else { fail++; console.log("FAIL:", JSON.stringify(text), "want", want, "got", got); }
}
// links
expect("تعالى هنا https://example.com", "link");
expect("ادخل www.google.com", "link");
expect("رابط t.me/xyz", "link");
expect("كلمني wa.me/2010", "link");
expect("الموقع example.com بسرعة", "link");
expect("شوف youtu.be/abc", "link");
expect("example dot com", "link");
// profanity — plain
expect("يا شرموطة", "word");
expect("انت خول", "word");
expect("كسمك", "word");
expect("يا ابن الكلب", "word");
expect("يا كلب", "word");
expect("يا حمار", "word");
expect("fuck you", "word");
expect("kosomak", "word");
expect("احا", "word");
// profanity — evasions
expect("ش ر م و ط ة", "word");
expect("ك.س.م.ك", "word");
expect("شرمووووطة", "word");
expect("يابن الكلب", "word");
expect("f u c k", "word");
// innocent — must pass
expect("السلام عليكم", null);
expect("عامل ايه يا صاحبي", null);
expect("كسوف الشمس كان امبارح", null);
expect("عايز زبدة وجبنة", null);
expect("العب يا وحش", null);
expect("تمام كده اللعبة حلوة", null);
expect("نيكل كروم", null); // contains نيك letters but innocent token نيكل
expect("good game", null);
expect("هههههه", null);
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
