const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto('https://auth.meta.com/?force_reauth=0');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(2000);
  
  // Click Continue with email
  const btn = await page.$('[role="button"]:has-text("email")');
  if (btn) {
    await btn.click();
    await page.waitForTimeout(3000);
  }
  
  // Get all input fields
  const inputs = await page.$$eval('input', els => els.map(e => ({
    type: e.type, name: e.name, id: e.id, placeholder: e.placeholder,
    'aria-label': e.getAttribute('aria-label'), visible: e.offsetParent !== null
  })));
  console.log('Inputs:', JSON.stringify(inputs, null, 2));
  
  await browser.close();
})();
