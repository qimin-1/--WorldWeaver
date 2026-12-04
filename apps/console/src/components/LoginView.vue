<script setup lang="ts">
import { ref } from 'vue';
import { KeyRound, ArrowRight } from 'lucide-vue-next';

import { store } from '../store';

const username = ref('operator');
const password = ref('');
const busy = ref(false);
const error = ref<string | null>(null);

async function submit(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    await store.login(username.value.trim(), password.value);
  } catch (err) {
    const detail = (err as { detail?: { message?: string } }).detail;
    error.value = detail?.message ?? '登录失败';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="login">
    <div class="login__field">
      <div class="login__brand">
        <svg viewBox="0 0 32 32" aria-hidden="true">
          <rect width="32" height="32" rx="8" fill="#1b1f26" />
          <path
            d="M7 22 16 8l9 14"
            stroke="#52d6c0"
            stroke-width="2.4"
            fill="none"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <circle cx="16" cy="8" r="2.6" fill="#52d6c0" />
        </svg>
        <div>
          <h1>织界</h1>
          <p>World Harness 控制台</p>
        </div>
      </div>

      <form class="login__form" @submit.prevent="submit">
        <div class="field">
          <label for="login-user">用户名</label>
          <input
            id="login-user"
            v-model="username"
            class="input"
            autocomplete="username"
            spellcheck="false"
          />
        </div>

        <div class="field">
          <label for="login-pass">口令</label>
          <input
            id="login-pass"
            v-model="password"
            class="input"
            type="password"
            autocomplete="current-password"
            placeholder="输入管理员口令"
          />
        </div>

        <p v-if="error" class="login__error" role="alert">{{ error }}</p>

        <button
          class="btn btn-primary login__submit"
          type="submit"
          :disabled="busy || password.length === 0"
        >
          <KeyRound :size="15" />
          <span>{{ busy ? '正在进入…' : '进入控制台' }}</span>
          <ArrowRight :size="15" />
        </button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.login {
  height: 100%;
  display: grid;
  place-items: center;
  padding: var(--s-6);
  background:
    radial-gradient(900px 520px at 50% -10%, rgba(15, 157, 138, 0.08), transparent 70%), var(--bg-0);
}

.login__field {
  width: 100%;
  max-width: 380px;
}

.login__brand {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  margin-bottom: var(--s-8);
}
.login__brand svg {
  width: 42px;
  height: 42px;
  flex: none;
  border: 1px solid var(--line-2);
  border-radius: 11px;
}
.login__brand h1 {
  font-size: var(--t-22);
  font-weight: 680;
  letter-spacing: 0.04em;
  line-height: 1.2;
}
.login__brand p {
  font-size: var(--t-13);
  color: var(--ink-3);
}

.login__form {
  display: flex;
  flex-direction: column;
  gap: var(--s-4);
  padding: var(--s-6);
  background: var(--bg-1);
  border: 1px solid var(--line-1);
  border-radius: var(--r-4);
  box-shadow: var(--sh-3);
}

.login__error {
  font-size: var(--t-13);
  color: var(--rose);
  padding: var(--s-2) var(--s-3);
  background: var(--rose-dim);
  border: 1px solid var(--rose-line);
  border-radius: var(--r-2);
}

.login__submit {
  height: 40px;
  margin-top: var(--s-1);
}
</style>
