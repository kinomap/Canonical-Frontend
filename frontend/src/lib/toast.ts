import {ref} from 'vue'
export const toastMessage=ref('')
let timer:ReturnType<typeof setTimeout>|undefined
/** 0.5.8: an optional shorter life for small confirmations («Ссылка скопирована»); notices keep 15 s. */
export function showToast(message:string,ms=15000){clearTimeout(timer);toastMessage.value=message;timer=setTimeout(()=>{toastMessage.value=''},ms)}
