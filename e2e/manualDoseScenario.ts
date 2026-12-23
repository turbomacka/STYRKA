import {expect,type Page} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {mkdirSync} from 'node:fs';

/** Same visible adaptation check locally and on the exact published artifact. */
export async function runManualDoseScenario(page:Page,dir:string):Promise<void> {
  await page.getByRole('button',{name:'Öppna passet',exact:true}).click();
  await page.getByRole('button',{name:'Starta passet',exact:true}).click();
  await expect(page.locator('.train-head h1')).toHaveText('Knäböj');
  const rows=page.getByRole('listitem',{name:/^Arbetsset \d+$/});
  const count=await rows.count();expect(count).toBeGreaterThanOrEqual(2);
  for(let i=1;i<=count;i++) {
    const row=page.getByRole('listitem',{name:`Arbetsset ${i}`,exact:true});
    await row.getByRole('button',{name:new RegExp(`Vikt set ${i}:`)}).click();
    await row.getByLabel('Vikt (kg)',{exact:true}).fill('50');
    await expect(row.getByRole('status')).toContainText('Planen sparad');
    await row.getByLabel('Repetitioner',{exact:true}).fill('10');
    await expect(row.getByRole('status')).toContainText('Planen sparad');
    await row.getByRole('button',{name:'Stäng',exact:true}).click();
    await row.getByRole('button',{name:`Registrera set ${i}`,exact:true}).click();
    await row.getByRole('group',{name:`Hur kändes setet? Set ${i}`,exact:true}).getByRole('button',{name:'Lätt',exact:true}).click();
    await expect(row).toContainText('Känsla: Lätt');
  }
  await page.getByRole('button',{name:'Avsluta',exact:true}).click();
  await page.getByRole('button',{name:'Avsluta och spara',exact:true}).click();
  const comparison=page.locator('section').filter({has:page.getByRole('heading',{name:'Ditt pass, övning för övning',exact:true})});
  await expect(comparison).toBeVisible();
  await page.getByLabel('Detaljer och nästa förslag för Knäböj',{exact:true}).click();
  await expect(comparison).toContainText('Du markerade seten som lätta.');
  // A category change alone must not suppress a supported trial from the chosen dose.
  // C's light day derives a lower-load, higher-rep dose from the actual 50 kg work; A's heavy day tries the supported weight step.
  await expect(comparison).toContainText(/Nästa förslag: 2 × 12 reps · 42,5 kg/);
  await expect(comparison).toContainText('Dina genomförda pass ger stöd för att prova ett litet steg');
  await expect(comparison).toContainText('Förslagen är preliminära');
  const before=await comparison.innerText();
  await page.reload();await page.getByLabel('Detaljer och nästa förslag för Knäböj',{exact:true}).click();await expect.poll(()=>comparison.innerText()).toBe(before);
  mkdirSync(dir,{recursive:true});
  await page.screenshot({path:`${dir}/manual-easy-trial.png`,fullPage:true});
  expect((await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze()).violations).toEqual([]);
  await page.getByRole('button',{name:'Till planen',exact:true}).click();
  const future=page.locator('.plan-row').filter({has:page.locator('.plan-row-title').filter({hasText:/^Pass 4 ·/})});
  await future.locator('.plan-row-head').click();
  const squat=future.locator('.ex-line').filter({hasText:'Knäböj'});
  await expect(squat).toContainText(/52[,.]5 kg/);
  await expect(squat).toContainText('3 × 3 reps');
  await page.screenshot({path:`${dir}/future-comparable-trial.png`,fullPage:true});
}
