import { test, expect } from '@playwright/test'

// The homepage demo: two clients, Ana and Bo, on a room simulated in the page.
// The room pauses at each step for the animation, so a write takes a few seconds.
test.setTimeout(60_000)

test('a write syncs, a stranger is refused, and a private note stays private', async ({ page }) => {
  await page.goto('/')
  const ana = page.getByTestId('client-A')
  const bo = page.getByTestId('client-B')
  const log = page.locator('.log')

  // the room seeds both panes, and each sees only its own notes
  await expect(ana.getByText('Bo turns 30, keep it quiet')).toBeVisible()
  await expect(bo.getByText('Ask Ana about the playlist')).toBeVisible()
  await expect(bo.getByText('Bo turns 30, keep it quiet')).toHaveCount(0)

  const title = `Balloons ${Date.now() % 10000}`
  await page.locator('#title-A').fill(title)
  await page.locator('#title-A').press('Enter')
  await expect(bo.getByText(title)).toBeVisible({ timeout: 15_000 })
  await expect(log).toContainText('INSERT INTO "todos"')

  await page.getByRole('button', { name: "Bo ticks Ana's todo" }).click()
  await expect(bo.locator('.error')).toContainText('403', { timeout: 15_000 })

  await page.getByRole('button', { name: 'Ana writes a private note' }).click()
  await expect(log).toContainText("Bo can't read it", { timeout: 15_000 })
  await expect(ana.getByText('Cake is in the back fridge')).toBeVisible()
  await expect(bo.getByText('Cake is in the back fridge')).toHaveCount(0)
})

test('the table refuses a long title, and Ana rolls back', async ({ page }) => {
  await page.goto('/')
  const ana = page.getByTestId('client-A')
  await expect(ana.getByText('Book the back room')).toBeVisible()
  await page.getByRole('button', { name: 'Ana sends a title the table refuses' }).click()
  await expect(ana.locator('.error')).toHaveText(/409 · CHECK: todos_title_len$/, { timeout: 15_000 })
  await expect(ana.getByText(/Hang the lanterns/)).toHaveCount(0)
})
