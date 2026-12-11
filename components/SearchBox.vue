<template>
  <div id="search-lylme" ref="rootEl">
    <div class="search-container">
      <div class="search-box">
        <div class="search-input-container">
          <!-- Search engine icon -->
          <div class="search-engine" @click="toggleDropdown">
            <div class="search-engine-icon">
              <IconComponent :icon="currentSearchEngine.icon || null" />
            </div>
            <div class="search-engine-arrow">
              <IconComponent v-if="showDropdown" icon="#icon-up" :size="16" />
              <IconComponent v-else icon="#icon-down" :size="16" />
            </div>
          </div>

          <!-- Search input -->
          <input
            ref="inputEl"
            v-model="searchQuery"
            type="text"
            class="search-input"
            :placeholder="currentSearchEngine.placeholder || '搜索…'"
            role="combobox"
            aria-autocomplete="list"
            aria-controls="search-suggest-list"
            :aria-expanded="showSuggest && suggestItems.length > 0"
            :aria-activedescendant="activeIndex >= 0 ? `search-suggest-${activeIndex}` : undefined"
            autocomplete="off"
            @focus="onFocus"
            @keydown.down.prevent="moveActive(1)"
            @keydown.up.prevent="moveActive(-1)"
            @keydown.enter="onEnter"
            @keydown.esc="closeSuggest"
          />

          <!-- Search button -->
          <button class="search-button" @click="handleSearch">
            <IconComponent icon="#icon-sousuo" />
          </button>
        </div>
      </div>

      <!-- 下拉菜单 -->
      <transition name="dropdown-expand">
        <div v-show="showDropdown" class="search-dropdown">
          <div class="dropdown-content">
            <div
              v-for="engine in engines"
              :key="engine.name"
              class="search-option"
              :class="{ active: currentSearchEngine.name === engine.name }"
              @click="selectSearchEngine(engine)"
            >
              <div class="option-icon">
                <IconComponent :icon="engine.icon" />
              </div>
              <div class="option-name">{{ engine.name }}</div>
            </div>
          </div>
        </div>
      </transition>
    </div>

    <!--
      联想词 / 历史记录。
      必须放在 .search-container 之外：该容器带 backdrop-filter，会把整个子树
      合并进毛玻璃合成层，导致下拉文字发虚（用鼠标选中文字触发重绘才会暂时变清晰）。
    -->
    <transition name="suggest-fade">
      <div
        v-if="showSuggest && suggestItems.length > 0"
        id="search-suggest-list"
        class="suggest-dropdown"
        role="listbox"
      >
        <div class="suggest-header">
          {{ suggestSource === 'history' ? '最近搜索' : '搜索建议' }}
        </div>
        <div
          v-for="(item, index) in suggestItems"
          :id="`search-suggest-${index}`"
          :key="`${suggestSource}-${item}`"
          class="suggest-item"
          :class="{ active: index === activeIndex }"
          role="option"
          :aria-selected="index === activeIndex"
          @mousedown.prevent="selectSuggestion(item)"
          @mouseenter="activeIndex = index"
        >
          <span class="suggest-icon">
            <IconComponent
              :icon="suggestSource === 'history' ? '#icon-history' : '#icon-sousuo'"
              :size="14"
            />
          </span>
          <span class="suggest-text">{{ item }}</span>
        </div>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import type { SearchEngine } from '~/types/config'
import IconComponent from './IconComponent.vue'

interface Props {
  searchEngines?: SearchEngine[]
  initialEngine?: SearchEngine | null
}

const props = withDefaults(defineProps<Props>(), {
  searchEngines: () => [],
  initialEngine: null
})

const emit = defineEmits<{
  (e: 'search', query: string, engine: SearchEngine): void
}>()

const HISTORY_KEY = 'homepage:search-history'
const MAX_HISTORY = 10
const MAX_SUGGEST = 8
const SUGGEST_DEBOUNCE_MS = 250

const rootEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)
const searchQuery = ref('')
const showDropdown = ref(false)

const suggestItems = ref<string[]>([])
const suggestSource = ref<'engine' | 'history'>('engine')
const showSuggest = ref(false)
const activeIndex = ref(-1)
const history = ref<string[]>([])

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let suggestController: AbortController | null = null
/**
 * 刚触发搜索时置位：window.open 会让原页面失焦，activeElement 仍停在输入框，
 * 清空输入后 watch 会把历史下拉重新打开，所以搜索后短暂抑制联想弹层。
 */
let suppressSuggest = false

// 直接使用父组件传入的配置，保证后台新增的搜索引擎即时生效
const engines = computed<SearchEngine[]>(() => props.searchEngines ?? [])

// 当前选中的搜索引擎：优先 initialEngine，否则第一个
const selectedName = ref<string>('')

const currentSearchEngine = computed<SearchEngine>(() => {
  const list = engines.value
  if (!list.length) {
    return { name: '', url: '', placeholder: '搜索…', icon: '' }
  }
  const matched = list.find((e) => e.name === selectedName.value)
  if (matched) return matched
  return props.initialEngine ?? list[0]
})

// 配置变化（如后台新增引擎）时，若当前选择已不存在则回退
watch(
  engines,
  (list) => {
    if (!list.length) {
      selectedName.value = ''
      return
    }
    if (!list.some((e) => e.name === selectedName.value)) {
      selectedName.value = (props.initialEngine ?? list[0]).name
    }
  },
  { immediate: true }
)

const toggleDropdown = () => {
  closeSuggest()
  showDropdown.value = !showDropdown.value
}

const selectSearchEngine = (engine: SearchEngine) => {
  selectedName.value = engine.name
  showDropdown.value = false
  // 换引擎后候选词可能不同，按新引擎重新取一次
  const keyword = searchQuery.value.trim()
  if (keyword) {
    scheduleSuggest(keyword)
  }
}

/* ---------------- 联想词 ---------------- */

function closeSuggest() {
  showSuggest.value = false
  activeIndex.value = -1
}

function onFocus() {
  showDropdown.value = false
  suppressSuggest = false
  if (searchQuery.value.trim()) return
  if (history.value.length) {
    suggestItems.value = history.value.slice(0, MAX_SUGGEST)
    suggestSource.value = 'history'
    showSuggest.value = true
  }
}

/** 本地搜索历史兜底：接口失败或引擎未收录时使用 */
function matchHistory(keyword: string): string[] {
  const lower = keyword.toLowerCase()
  return history.value
    .filter((item) => item.toLowerCase().includes(lower) && item !== keyword)
    .slice(0, MAX_SUGGEST)
}

function scheduleSuggest(keyword: string) {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    void fetchSuggestions(keyword)
  }, SUGGEST_DEBOUNCE_MS)
}

async function fetchSuggestions(keyword: string) {
  const engine = currentSearchEngine.value
  suggestController?.abort()

  if (!engine?.url) {
    suggestItems.value = matchHistory(keyword)
    suggestSource.value = 'history'
    showSuggest.value = suggestItems.value.length > 0
    activeIndex.value = -1
    return
  }

  const controller = new AbortController()
  suggestController = controller

  try {
    const res = await $fetch<{ suggestions?: string[] }>('/api/suggest', {
      query: { engine: engine.url, q: keyword },
      signal: controller.signal
    })
    // 输入已变化，丢弃过期结果
    if (searchQuery.value.trim() !== keyword) return

    const list = (res?.suggestions ?? []).filter(Boolean).slice(0, MAX_SUGGEST)
    if (list.length) {
      suggestItems.value = list
      suggestSource.value = 'engine'
    } else {
      suggestItems.value = matchHistory(keyword)
      suggestSource.value = 'history'
    }
    showSuggest.value = suggestItems.value.length > 0
    activeIndex.value = -1
  } catch {
    if (controller.signal.aborted) return
    if (searchQuery.value.trim() !== keyword) return
    suggestItems.value = matchHistory(keyword)
    suggestSource.value = 'history'
    showSuggest.value = suggestItems.value.length > 0
    activeIndex.value = -1
  }
}

watch(searchQuery, (value) => {
  if (debounceTimer) clearTimeout(debounceTimer)
  suggestController?.abort()

  const keyword = value.trim()

  if (!keyword) {
    if (suppressSuggest) {
      closeSuggest()
      return
    }
    suggestItems.value = history.value.slice(0, MAX_SUGGEST)
    suggestSource.value = 'history'
    showSuggest.value = suggestItems.value.length > 0 && document.activeElement === inputEl.value
    activeIndex.value = -1
    return
  }

  showSuggest.value = true
  activeIndex.value = -1
  scheduleSuggest(keyword)
})

function moveActive(delta: number) {
  if (!suggestItems.value.length) {
    onFocus()
    return
  }
  const total = suggestItems.value.length
  if (!showSuggest.value) {
    showSuggest.value = true
  }
  if (activeIndex.value < 0) {
    activeIndex.value = delta > 0 ? 0 : total - 1
    return
  }
  activeIndex.value = (activeIndex.value + delta + total) % total
}

/* ---------------- 搜索 ---------------- */

function pushHistory(word: string) {
  const next = [word, ...history.value.filter((item) => item !== word)].slice(0, MAX_HISTORY)
  history.value = next
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next))
  } catch {
    // 隐私模式等场景下 localStorage 不可用，忽略即可
  }
}

function runSearch(word: string) {
  const engine = currentSearchEngine.value
  if (!engine?.url) return

  const url = buildSearchUrl(engine.url, encodeURIComponent(word))
  window.open(url, '_blank')

  pushHistory(word)
  emit('search', word, engine)

  suppressSuggest = true
  inputEl.value?.blur()
  searchQuery.value = ''
  closeSuggest()

  // watch 在微任务里执行，留一个宏任务再解除抑制，避免历史下拉被重新打开
  setTimeout(() => {
    suppressSuggest = false
  }, 300)
}

const handleSearch = () => {
  const keyword = searchQuery.value.trim()
  if (keyword) {
    runSearch(keyword)
    return
  }

  // 没有关键词时直接打开搜索引擎首页
  const engine = currentSearchEngine.value
  if (!engine?.url) return
  try {
    const origin = new URL(engine.url).origin
    window.open(origin, '_blank')
  } catch {
    // URL 非法则忽略
  }
  closeSuggest()
}

function selectSuggestion(item: string) {
  runSearch(item)
}

function onEnter(event: KeyboardEvent) {
  // 中文输入法确认候选词时不应触发搜索
  if (event.isComposing) return
  if (activeIndex.value >= 0) {
    const picked = suggestItems.value[activeIndex.value]
    if (picked) {
      selectSuggestion(picked)
      return
    }
  }
  handleSearch()
}

/**
 * 构造搜索 URL。
 *
 * 推荐在配置里使用 {query} 占位符，例如 `https://www.baidu.com/s?wd={query}`。
 * 兼容旧配置：URL 以 `...?q=` 形式结尾时直接拼接关键词，其余回退为 `?q=关键词`。
 */
function buildSearchUrl(url: string, encodedKeyword: string): string {
  if (url.includes('{query}')) {
    return url.split('{query}').join(encodedKeyword)
  }
  if (/[?&][^=&#]*=$/.test(url)) {
    return `${url}${encodedKeyword}`
  }
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}q=${encodedKeyword}`
}

/* ---------------- 生命周期 ---------------- */

function onDocumentClick(event: MouseEvent) {
  if (!rootEl.value) return
  if (rootEl.value.contains(event.target as Node)) return
  closeSuggest()
  showDropdown.value = false
}

onMounted(() => {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        history.value = parsed
          .filter((item): item is string => typeof item === 'string')
          .slice(0, MAX_HISTORY)
      }
    }
  } catch {
    // 历史记录损坏时忽略，不影响搜索
  }

  document.addEventListener('click', onDocumentClick)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  if (debounceTimer) clearTimeout(debounceTimer)
  suggestController?.abort()
})
</script>

<style scoped>
#search-lylme {
  width: 100%;
  max-width: 1200px;
  margin: 0 auto;
  position: relative;
  /* 抬高整块搜索区，避免联想下拉被后面的分类区（contain: layout）覆盖 */
  z-index: 10;
  /*
   * 关键：#main 上有 `text-shadow: 0 0 3px rgba(0,0,0,.7)`（给页面白字加描边），
   * 它是可继承属性，会让联想下拉/引擎名/输入框的深色小字都套上一圈 3px 黑灰晕，
   * 15px 中文笔画间隙被填死，看起来就是"糊"。这里整块关掉，页面其它文字不受影响。
   */
  text-shadow: none;
}

.search-container {
  position: relative;
  /* background: rgba(255, 255, 255, 0.95); */
  border-radius: 25px;
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0);
  border: 1px solid rgba(255, 255, 255, 0);
  overflow: visible !important;
  /* border: 2px solid blue; 调试用边框 */
}

.search-box {
  display: flex;
  align-items: center;
  padding: 8px;
  position: relative;
  z-index: 1;
}

.search-input-container {
  flex: 1;
  display: flex;
  align-items: center;
  background: rgba(255, 255, 255, 0.8);
  height: 60px;
  border-radius: 20px;
  padding: 0 16px 0 16px;
  position: relative;
}

.search-engine {
  display: flex;
  align-items: center;
  margin-right: 12px;
  cursor: pointer;
  position: relative;
}

.search-engine-icon {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: rgb(255, 255, 255);
  margin-right: 6px;
}

.search-engine-icon :deep(svg) {
  width: 20px;
  height: 20px;
  /* 全局 svg.icon 带左右 margin，会把图标挤出容器并被 flex 压缩 */
  margin: 0;
  flex-shrink: 0;
}

.search-engine-arrow {
  width: 16px;
  height: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #666;
}

.search-engine-arrow :deep(svg) {
  width: 16px;
  height: 16px;
  margin: 0;
  flex-shrink: 0;
}

.search-input {
  flex: 1;
  border: none;
  background: transparent;
  font-size: 16px;
  outline: none;
  color: #333;
  padding: 12px 0;
  /* 表单控件默认用 Arial，会和页面其它文字（含候选词）不一致，这里统一字体栈 */
  font-family: inherit;
}

.search-input::placeholder {
  color: #999;
}

.search-button {
  width: 45px;
  height: 45px;
  border-radius: 50%;
  background: #4a91e200;
  border: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  transition: all 0.3s ease;
  flex-shrink: 0;
  margin-left: 8px;
}

.search-button:hover {
  /* background: #357abd; */
  transform: scale(1.05);
}

/* 联想词 / 历史记录下拉 */
.suggest-dropdown {
  position: absolute;
  /*
   * 相对 #search-lylme 定位（下拉已移出 .search-container）。
   * 9px = 容器 1px 边框 + .search-box 8px 内边距，与输入框左右边缘对齐。
   */
  top: 100%;
  left: 9px;
  right: 9px;
  z-index: 60;
  padding: 6px;
  border-radius: 16px;
  /*
   * 不使用 backdrop-filter：背景接近纯白，模糊几乎看不出来，
   * 却会让整层变成独立合成层，文字在部分环境下会发虚。
   * 底色用不透明纯白，也避免半透明合成对文字边缘的柔化。
   */
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.06);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.12);
  max-height: 340px;
  overflow-y: auto;
}

.suggest-header {
  padding: 6px 10px 4px;
  font-size: 12px;
  /* 页面整体 font-weight 是 700，灰底小字用粗体会发糊，这里显式恢复常规字重 */
  font-weight: 400;
  color: #999;
}

.suggest-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 15px;
  /* 同上：覆盖 #main 继承下来的 700，14px 粗体中文在浅底上很容易糊 */
  font-weight: 400;
  color: #333;
}

.suggest-item.active {
  background: rgba(74, 144, 226, 0.12);
}

.suggest-icon {
  width: 18px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #888;
  flex-shrink: 0;
}

/* 全局 svg.icon 带左右 margin，且默认会被 flex 压缩，这里统一压成 14px */
.suggest-icon :deep(svg) {
  width: 14px;
  height: 14px;
  margin: 0;
  flex-shrink: 0;
}

.suggest-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 移动端适配 */
@media (max-width: 768px) {
  .search-box {
    padding: 6px;
  }

  .search-input-container {
    padding: 0 12px 0 12px;
  }

  .search-engine-icon {
    width: 28px;
    height: 28px;
  }

  .search-button {
    width: 32px;
    height: 32px;
    margin-left: 6px;
  }

  .search-input {
    font-size: 14px;
    padding: 10px 0;
  }

  .suggest-item {
    padding: 8px;
    font-size: 14px;
  }

  .suggest-dropdown {
    /* 移动端 .search-box 内边距是 6px，加上 1px 边框 */
    left: 7px;
    right: 7px;
  }
}
</style>

<style>
/* 下拉菜单展开动画 */
.dropdown-enter-active {
  /* transition: all 0.1s ease; */
  overflow: hidden;
}

.dropdown-leave-active {
  /* transition: all 0.15s ease; */
  overflow: hidden;
}

.dropdown-enter-from,
.dropdown-leave-to {
  max-height: 0;
  opacity: 0;
}

.dropdown-enter-to,
.dropdown-leave-from {
  opacity: 1;
}

.search-dropdown {
  background: rgba(255, 255, 255, 0);
  border-radius: 16px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0);
  border: 1px solid rgba(255, 255, 255, 0);
  backdrop-filter: blur(10px);
  overflow: hidden;
  margin-top: 12px;
  /* animation: dropdownSlideIn 0.1s ease-out; */
}

/* 联想词下拉出现动画 */
.suggest-fade-enter-active,
.suggest-fade-leave-active {
  transition:
    opacity 0.12s ease,
    transform 0.12s ease;
}

.suggest-fade-enter-from,
.suggest-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@keyframes dropdownSlideIn {
  from {
    opacity: 0;
    transform: translateY(-5px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.dropdown-content {
  max-height: 400px;
  overflow-y: auto;
  padding: 12px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(100px, 1fr));
  gap: 8px;
}

.search-option {
  display: flex;
  align-items: center;
  padding: 10px 12px;
  cursor: pointer;
  /* transition: all 0.1s ease; */
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.7);
  border: 1px solid rgba(0, 0, 0, 0.05);
  white-space: nowrap;
  min-width: 0;
}

.search-option:hover {
  background: rgba(74, 144, 226, 0.1);
  border-color: rgba(74, 144, 226, 0.2);
}

.search-option.active {
  background: rgb(255, 255, 255);
  border-color: rgba(74, 144, 226, 0.3);
}

.option-icon {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-right: 8px;
  background: rgba(0, 0, 0, 0.05);
  border-radius: 50%;
  flex-shrink: 0;
}

.option-icon :deep(svg) {
  width: 16px;
  height: 16px;
}

.option-name {
  font-size: 13px;
  font-weight: 500;
  color: #333;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}
</style>
