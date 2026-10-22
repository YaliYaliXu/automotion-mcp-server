const mockCreate = jest.fn()

jest.mock('openai', () =>
  jest.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreate } },
  }))
)

import { extractListings, parseKnownListings, acceptListingUrl } from './listingExtract'
import type { ListingHit } from './tavily'
import type { SearchTarget } from './searchTarget'

const target = (over: Partial<SearchTarget> = {}): SearchTarget => ({
  make: 'BMW', model: 'X5', makeZh: '宝马', modelZh: 'X5', locale: 'en', ...over,
})

// Trimmed from real Tavily markdown for www.iautos.cn/shop-392070/baoma-baomax5-...
const IAUTOS = `
* [默认排序](https://www.iautos.cn/shop-392070/baoma-baomax5/)
* [按价格](https://www.iautos.cn/shop-392070/baoma-baomax5-pasds2vepcatcpbnscac/)

* [![](https://s2.iautos.cn/source/carupload/photo/2025/0216/14/a.jpg-mediumpic)

  ###### 2022款 3.0T 尊享型M运动套装

  *2021*年 *4*万公里 ***￥*44.98*万***](https://www.iautos.cn/usedcar-15089966.html)
* [![](https://s3.iautos.cn/source/carupload/photo/2025/0211/14/b.jpg-mediumpic)

  ###### 2023款 2.0T 尊享型M运动套装

  *2023*年 *2*万公里 ***￥*34.98*万***](https://www.iautos.cn/usedcar-15086936.html)
`

// Trimmed from real Tavily markdown for www.58.com/ppfcxyh720
const FIFTY_EIGHT = `
[练手车

5万以内的优质车源](//bj.58.com/ershouche/pve_5864_0_5/ )

* [![](//img.58cdn.com.cn/n/images/list/noimg.gif)

  车况描述： 上牌时间为2011年12月，表显行驶里程16.3万公里，整体外观内饰保持良好。](//wh.58.com/ershouche/68177920842631x.shtml)

  宝马 X5(进口) 2011款 xDrive50i 豪华型

  *￥*1.58*万*  *武汉*

  *上牌 2011/12* *里程 12万公里*
* [![](//img.58cdn.com.cn/n/images/list/noimg.gif)

  一手，可过三方，两件喷漆](//dl.58.com/ershouche/68124746806424x.shtml)

  宝马 X5(进口) 2014款 xDrive50i M运动型

  *￥*17.00*万*  *大连*

  *上牌 2016/1* *里程 8万公里*
`

const page = (url: string, rawContent: string, title = '宝马X5二手车'): ListingHit => ({
  url, title, snippet: '', source: url.includes('58') ? '58' : 'iautos', rawContent,
})

beforeEach(() => mockCreate.mockReset())

describe('parseKnownListings', () => {
  it('parses iautos list items, crediting the page-level brand/model', () => {
    const cars = parseKnownListings(page('https://www.iautos.cn/shop-392070/baoma-baomax5-pasds9vepcatcpbnscac', IAUTOS), target())
    expect(cars).toHaveLength(2)
    expect(cars[0]).toMatchObject({
      externalCode: 'iautos:15089966',
      sourceUrl: 'https://www.iautos.cn/usedcar-15089966.html',
      name: '宝马 X5 2022款 3.0T 尊享型M运动套装',
      make: '宝马',
      model: 'X5',
      price: 449800,
      mileage: 40000,
      modelYear: 2022,
      registerDate: '2021',
      displacement: 3.0,
      coverImage: 'https://s2.iautos.cn/source/carupload/photo/2025/0216/14/a.jpg-mediumpic',
    })
  })

  it('does not repeat the brand when the series name already carries it', () => {
    const cars = parseKnownListings(
      page('https://www.iautos.cn/shop-392070/x', IAUTOS),
      target({ make: 'BMW', model: 'X5', makeZh: '宝马', modelZh: '宝马X5' })
    )
    expect(cars[0].name).toBe('宝马X5 2022款 3.0T 尊享型M运动套装')
  })

  it('does not credit brand/model when the page title is about another car', () => {
    const cars = parseKnownListings(page('https://www.iautos.cn/shop-1/x', IAUTOS, '奔驰GLC二手车'), target())
    expect(cars[0].make).toBeUndefined()
    expect(cars[0].name).toBe('2022款 3.0T 尊享型M运动套装')
  })

  it('parses 58 list items: title, price, city, registration, the 里程 mileage (not the description)', () => {
    const cars = parseKnownListings(page('https://www.58.com/ppfcxyh720', FIFTY_EIGHT), target())
    expect(cars).toHaveLength(2)
    expect(cars[0]).toMatchObject({
      externalCode: '58:68177920842631',
      sourceUrl: 'https://wh.58.com/ershouche/68177920842631x.shtml',
      name: '宝马 X5(进口) 2011款 xDrive50i 豪华型',
      price: 15800,
      mileage: 120000,
      modelYear: 2011,
      registerDate: '2011-12',
      cityLabel: '武汉',
    })
    expect(cars[0].coverImage).toBeUndefined() // noimg placeholder dropped
    expect(cars[1].price).toBe(170000)
  })

  it('ignores navigation / filter links', () => {
    const cars = parseKnownListings(page('https://www.58.com/ppfcxyh720', FIFTY_EIGHT), target())
    expect(cars.map((c) => c.sourceUrl).some((u) => u.includes('pve_'))).toBe(false)
  })
})

describe('acceptListingUrl', () => {
  const p = { url: 'https://www.taoche.com/list/bmw-x5/', rawContent: 'see [car](//www.taoche.com/buycar/b-123.html)' }

  it('accepts same-site links that appear on the page', () => {
    expect(acceptListingUrl('//www.taoche.com/buycar/b-123.html', p)).toBe('https://www.taoche.com/buycar/b-123.html')
  })

  it('rejects links not on the page (hallucinated), other sites, and the list page itself', () => {
    expect(acceptListingUrl('https://www.taoche.com/buycar/b-999.html', p)).toBeNull()
    expect(acceptListingUrl('https://www.dongchedi.com/usedcar/1', p)).toBeNull()
    expect(acceptListingUrl(p.url, p)).toBeNull()
  })

  it('enforces the detail shape on known sites', () => {
    const known = { url: 'https://www.58.com/a/x', rawContent: '(//bj.58.com/ershouche/pve_1/) (//wh.58.com/ershouche/1x.shtml)' }
    expect(acceptListingUrl('//bj.58.com/ershouche/pve_1/', known)).toBeNull()
    expect(acceptListingUrl('//wh.58.com/ershouche/1x.shtml', known)).toBe('https://wh.58.com/ershouche/1x.shtml')
  })
})

describe('extractListings', () => {
  const llmReply = (cars: object[]) => ({
    choices: [{ message: { tool_calls: [{ function: { name: 'set_listings', arguments: JSON.stringify({ cars }) } }] } }],
  })

  it('parses known sites without calling the LLM', async () => {
    const cars = await extractListings(page('https://www.58.com/ppfcxyh720', FIFTY_EIGHT), target())
    expect(cars).toHaveLength(2)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('uses the LLM for other sites and keeps only URLs present on the page', async () => {
    mockCreate.mockResolvedValue(llmReply([
      { url: '//www.taoche.com/buycar/b-123.html', make: '宝马', model: 'X5', name: '2022款 xDrive30Li', price_cny: 450000 },
      { url: 'https://www.taoche.com/buycar/b-made-up.html', make: '宝马', model: 'X5' },
    ]))
    const cars = await extractListings(
      { url: 'https://www.taoche.com/list/bmw-x5/', title: 't', snippet: '', source: 'taoche', rawContent: 'x [car](//www.taoche.com/buycar/b-123.html)' },
      target()
    )
    expect(cars).toHaveLength(1)
    expect(cars[0]).toMatchObject({ sourceUrl: 'https://www.taoche.com/buycar/b-123.html', name: '宝马 X5 2022款 xDrive30Li', price: 450000 })
  })

  it('skips empty and captcha pages without an LLM call', async () => {
    expect(await extractListings(page('https://m.renrenche.com/cn/x', ''), target())).toEqual([])
    expect(await extractListings({ url: 'https://m.renrenche.com/cn/x', title: '', snippet: '', source: 'renrenche', rawContent: '历史搜索 验证码不正确' }, target())).toEqual([])
    expect(mockCreate).not.toHaveBeenCalled()
  })
})
