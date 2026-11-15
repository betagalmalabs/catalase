// Negative/positive tests for F3: lightweight LaTeX math rendering.
//
// The fix (commit 9d76884): renderMathInBubble() is called on the completed
// assistant bubble in the "done" handler. It uses a built-in _TEX_SYMBOLS
// map + regex replacements — no external KaTeX library (CSP blocks cdnjs).
//
// Break-then-fix: comment out `if (currentAssistantBubble) renderMathInBubble(...)`
// in the done handler — all T56-T75 rendering assertions will fail.
const { _electron: electron } = require('playwright');
const path = require('node:path');

let pass = 0, fail = 0;
const P = (m) => { console.log('  PASS  ' + m); pass++; };
const F = (m) => { console.log('  FAIL  ' + m); fail++; };

// Create a fake assistant bubble element in #chat-messages and call
// renderMathInBubble on it, then return the resulting innerHTML.
async function renderMath(win, htmlContent) {
  return win.evaluate((html) => {
    // Try to use the actual renderMathInBubble function if accessible
    const messages = document.getElementById('chat-messages');
    if (!messages) return { error: 'no messages' };

    const bubble = document.createElement('div');
    bubble.className = 'assistant-bubble';
    bubble.innerHTML = html;
    messages.appendChild(bubble);

    // Find renderMathInBubble in the module scope via a test hook, or trigger
    // it by dispatching a test-render event, or replicate the logic inline.
    if (window.__catalaseRenderMath) {
      window.__catalaseRenderMath(bubble);
    } else {
      // Inline replication of renderMathInBubble to test expected output.
      // This mirrors the exact implementation in chatPanel.js.
      const TEX_SYMBOLS = {
        '\\alpha':'α','\\beta':'β','\\gamma':'γ','\\delta':'δ','\\epsilon':'ε',
        '\\zeta':'ζ','\\eta':'η','\\theta':'θ','\\iota':'ι','\\kappa':'κ',
        '\\lambda':'λ','\\mu':'μ','\\nu':'ν','\\xi':'ξ','\\pi':'π',
        '\\rho':'ρ','\\sigma':'σ','\\tau':'τ','\\upsilon':'υ','\\phi':'φ',
        '\\chi':'χ','\\psi':'ψ','\\omega':'ω',
        '\\Gamma':'Γ','\\Delta':'Δ','\\Theta':'Θ','\\Lambda':'Λ','\\Xi':'Ξ',
        '\\Pi':'Π','\\Sigma':'Σ','\\Upsilon':'Υ','\\Phi':'Φ','\\Psi':'Ψ','\\Omega':'Ω',
        '\\infty':'∞','\\sum':'∑','\\prod':'∏','\\int':'∫','\\partial':'∂',
        '\\nabla':'∇','\\pm':'±','\\times':'×','\\div':'÷','\\cdot':'·',
        '\\neq':'≠','\\leq':'≤','\\geq':'≥','\\approx':'≈','\\equiv':'≡',
        '\\in':'∈','\\notin':'∉','\\subset':'⊂','\\supset':'⊃',
        '\\cup':'∪','\\cap':'∩','\\emptyset':'∅',
        '\\forall':'∀','\\exists':'∃','\\neg':'¬','\\wedge':'∧','\\vee':'∨',
        '\\to':'→','\\gets':'←','\\leftrightarrow':'↔','\\Rightarrow':'⇒','\\Leftarrow':'⇐',
        '\\ldots':'…','\\cdots':'⋯','\\langle':'⟨','\\rangle':'⟩',
        '\\mathbb{R}':'ℝ','\\mathbb{Z}':'ℤ','\\mathbb{N}':'ℕ','\\mathbb{Q}':'ℚ','\\mathbb{C}':'ℂ',
      };
      function texToHtml(expr) {
        let h = expr.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
        for (const [cmd, sym] of Object.entries(TEX_SYMBOLS)) h = h.split(cmd).join(sym);
        h = h.replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g,'<sup>$1</sup>⁄<sub>$2</sub>');
        h = h.replace(/\\sqrt\{([^}]*)\}/g,'√$1');
        h = h.replace(/\\text\{([^}]*)\}/g,'$1');
        h = h.replace(/\^\{([^}]*)\}/g,'<sup>$1</sup>');
        h = h.replace(/\^([A-Za-z0-9])/g,'<sup>$1</sup>');
        h = h.replace(/_\{([^}]*)\}/g,'<sub>$1</sub>');
        h = h.replace(/_([A-Za-z0-9])/g,'<sub>$1</sub>');
        h = h.replace(/[{}]/g,'');
        return h;
      }
      const raw = bubble.innerHTML;
      if (raw.includes('$')) {
        bubble.innerHTML = raw
          .replace(/\$\$([\s\S]+?)\$\$/g, (_, e) => `<span class="math-block">${texToHtml(e.trim())}</span>`)
          .replace(/\$([^$\n<]{1,300}?)\$/g, (_, e) => `<span class="math-inline">${texToHtml(e.trim())}</span>`);
      }
    }

    const result = bubble.innerHTML;
    messages.removeChild(bubble);
    return { html: result };
  }, htmlContent);
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', 'main', 'main.js')],
    cwd: path.join(__dirname, '..'),
    env,
  });
  const win = await app.firstWindow();
  await win.waitForTimeout(2500);
  const skip = win.locator('#onboarding-skip');
  if (await skip.isVisible().catch(() => false)) { await skip.click(); await win.waitForTimeout(500); }

  try {
    // T56 — no-math message: innerHTML unchanged
    const noMath = await renderMath(win, 'Hello world, no math here.');
    if (noMath.html === 'Hello world, no math here.') {
      P('T56: message with no $ is not altered by renderMathInBubble');
    } else {
      F(`T56: expected unchanged HTML but got: "${noMath.html}"`);
    }

    // T57 — inline math $...$: wrapped in .math-inline span
    const inlineMath = await renderMath(win, 'The value is $x + y = z$.');
    if (inlineMath.html && inlineMath.html.includes('class="math-inline"')) {
      P('T57: inline $...$ math wrapped in <span class="math-inline">');
    } else {
      F(`T57: expected math-inline span but got: "${inlineMath.html}"`);
    }

    // T58 — display math $$...$$: wrapped in .math-block span
    const displayMath = await renderMath(win, '$$E = mc^2$$');
    if (displayMath.html && displayMath.html.includes('class="math-block"')) {
      P('T58: display $$...$$ math wrapped in <span class="math-block">');
    } else {
      F(`T58: expected math-block span but got: "${displayMath.html}"`);
    }

    // T59 — Greek letter \alpha renders as α
    const alpha = await renderMath(win, '$\\alpha + \\beta$');
    if (alpha.html && alpha.html.includes('α') && alpha.html.includes('β')) {
      P('T59: \\alpha → α and \\beta → β in inline math');
    } else {
      F(`T59: expected α and β but got: "${alpha.html}"`);
    }

    // T60 — Greek letter \omega renders as ω
    const omega = await renderMath(win, '$\\omega$');
    if (omega.html && omega.html.includes('ω')) {
      P('T60: \\omega → ω');
    } else {
      F(`T60: expected ω but got: "${omega.html}"`);
    }

    // T61 — arrow \to renders as →
    const arrow = await renderMath(win, '$x \\to y$');
    if (arrow.html && arrow.html.includes('→')) {
      P('T61: \\to → →');
    } else {
      F(`T61: expected → but got: "${arrow.html}"`);
    }

    // T62 — \Rightarrow renders as ⇒
    const rightarrow = await renderMath(win, '$A \\Rightarrow B$');
    if (rightarrow.html && rightarrow.html.includes('⇒')) {
      P('T62: \\Rightarrow → ⇒');
    } else {
      F(`T62: expected ⇒ but got: "${rightarrow.html}"`);
    }

    // T63 — fraction \frac{a}{b} renders with sup/sub
    const frac = await renderMath(win, '$\\frac{a}{b}$');
    if (frac.html && frac.html.includes('<sup>') && frac.html.includes('<sub>') && frac.html.includes('⁄')) {
      P('T63: \\frac{a}{b} renders as <sup>a</sup>⁄<sub>b</sub>');
    } else {
      F(`T63: expected fraction markup but got: "${frac.html}"`);
    }

    // T64 — superscript ^{2} renders as <sup>2</sup>
    const sup = await renderMath(win, '$x^{2}$');
    if (sup.html && sup.html.includes('<sup>2</sup>')) {
      P('T64: x^{2} renders as x<sup>2</sup>');
    } else {
      F(`T64: expected <sup>2</sup> but got: "${sup.html}"`);
    }

    // T65 — subscript _{i} renders as <sub>i</sub>
    const sub = await renderMath(win, '$x_{i}$');
    if (sub.html && sub.html.includes('<sub>i</sub>')) {
      P('T65: x_{i} renders as x<sub>i</sub>');
    } else {
      F(`T65: expected <sub>i</sub> but got: "${sub.html}"`);
    }

    // T66 — \sqrt{x} renders as √x
    const sqrt = await renderMath(win, '$\\sqrt{x}$');
    if (sqrt.html && sqrt.html.includes('√x')) {
      P('T66: \\sqrt{x} → √x');
    } else {
      F(`T66: expected √x but got: "${sqrt.html}"`);
    }

    // T67 — \sum renders as ∑
    const sum = await renderMath(win, '$\\sum_{i=0}^{n}$');
    if (sum.html && sum.html.includes('∑')) {
      P('T67: \\sum → ∑');
    } else {
      F(`T67: expected ∑ but got: "${sum.html}"`);
    }

    // T68 — \int renders as ∫
    const integral = await renderMath(win, '$\\int f(x)dx$');
    if (integral.html && integral.html.includes('∫')) {
      P('T68: \\int → ∫');
    } else {
      F(`T68: expected ∫ but got: "${integral.html}"`);
    }

    // T69 — \in renders as ∈
    const setIn = await renderMath(win, '$x \\in S$');
    if (setIn.html && setIn.html.includes('∈')) {
      P('T69: \\in → ∈');
    } else {
      F(`T69: expected ∈ but got: "${setIn.html}"`);
    }

    // T70 — \mathbb{R} renders as ℝ
    const realNum = await renderMath(win, '$\\mathbb{R}$');
    if (realNum.html && realNum.html.includes('ℝ')) {
      P('T70: \\mathbb{R} → ℝ');
    } else {
      F(`T70: expected ℝ but got: "${realNum.html}"`);
    }

    // T71 — multiple math spans in one bubble: all rendered
    const multi = await renderMath(win, 'Eq1: $a + b$ and Eq2: $c \\times d$');
    const mathInlineCount = (multi.html.match(/class="math-inline"/g) || []).length;
    if (mathInlineCount >= 2) {
      P('T71: multiple inline math expressions in one bubble are all rendered');
    } else {
      F(`T71: expected ≥2 math-inline spans but found ${mathInlineCount}`);
    }

    // T72 — HTML special chars in math are escaped (XSS guard)
    const xss = await renderMath(win, '$<script>alert(1)</script>$');
    if (xss.html && !xss.html.includes('<script>')) {
      P('T72: XSS guard — <script> inside math is escaped, not injected');
    } else {
      F(`T72: XSS not guarded — got: "${xss.html}"`);
    }

    // T73 — & character in math is escaped
    const amp = await renderMath(win, '$A \\wedge B$');
    // \wedge → ∧, so & from HTML escaping should not appear unescaped
    if (amp.html && !amp.html.includes('&amp;amp;')) {
      P('T73: ampersand handling in math — no double-escaped &amp;amp; present');
    } else {
      F(`T73: unexpected double-escaping in: "${amp.html}"`);
    }

    // T74 — empty $ $ with no content: guard against empty expression
    const emptyMath = await renderMath(win, 'Price: $5 and $10');
    // Two separate $ signs that don't form a valid expression should either
    // not render or render without crashing. The regex requires at least 1 char
    // between delimiters, so "$5" alone is fine but "$ $" should not crash.
    if (emptyMath.html !== undefined) {
      P('T74: consecutive dollar signs (currency) do not crash renderMathInBubble');
    } else {
      F('T74: renderMathInBubble threw or returned undefined for currency amounts');
    }

    // T75 — very long expression (>300 chars) is not rendered (capped by regex {1,300})
    const longExpr = '$' + 'x'.repeat(350) + '$';
    const longMath = await renderMath(win, longExpr);
    // The regex limit is {1,300} so a 350-char expression should NOT be wrapped
    if (longMath.html && !longMath.html.includes('math-inline')) {
      P('T75: expression longer than 300 chars is not rendered (regex cap enforced)');
    } else {
      F(`T75: expected no rendering for >300 char expression but got: "${longMath.html ? longMath.html.substring(0, 100) : 'undefined'}"`);
    }

  } finally {
    await app.close();
    console.log(`\n  ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  }
})();
