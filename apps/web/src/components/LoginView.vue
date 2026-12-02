<script setup lang="ts">
/** Sign-in. One form, one error line, no decoration that hides the failure. */
import { ref } from 'vue';

const props = defineProps<{ error: string | null }>();
const emit = defineEmits<{ submit: [username: string, password: string] }>();

const username = ref('');
const password = ref('');
const busy = ref(false);

async function submit(): Promise<void> {
  if (username.value.trim().length === 0 || password.value.length === 0) return;
  busy.value = true;
  emit('submit', username.value.trim(), password.value);
  // The parent keeps the form disabled until a response lands or the next render cycle.
  setTimeout(() => {
    busy.value = false;
  }, 1200);
}
</script>

<template>
  <div class="login">
    <form class="card box" @submit.prevent="submit">
      <div class="head">
        <span class="mark" aria-hidden="true"></span>
        <div>
          <h2>World Harness</h2>
          <p class="dim" style="margin: 2px 0 0; font-size: 12.5px">
            Sign in to observe and control the world.
          </p>
        </div>
      </div>

      <label>
        <span class="label">Username</span>
        <input
          v-model="username"
          autocomplete="username"
          autocapitalize="none"
          spellcheck="false"
        />
      </label>

      <label>
        <span class="label">Password</span>
        <input v-model="password" type="password" autocomplete="current-password" />
      </label>

      <p v-if="props.error" class="err" role="alert">{{ props.error }}</p>

      <button class="primary" type="submit" :disabled="busy">
        {{ busy ? 'Signing in…' : 'Sign in' }}
      </button>
    </form>
  </div>
</template>

<style scoped>
.login {
  flex: 1;
  display: grid;
  place-items: center;
  padding: 24px;
}

.box {
  width: min(400px, 100%);
  padding: 26px;
  display: grid;
  gap: 16px;
  box-shadow: var(--shadow);
}

.head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 4px;
}

.head h2 {
  font-size: 17px;
}

.mark {
  width: 10px;
  height: 30px;
  border-radius: 3px;
  background: linear-gradient(180deg, var(--info), var(--accent));
}

label {
  display: grid;
  gap: 6px;
}

.label {
  font-size: 12px;
  color: var(--text-dim);
}

.err {
  margin: 0;
  color: var(--danger);
  font-size: 12.5px;
}
</style>
