import { Keyboard, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import type { Translator } from '../i18n';
import type { FeeState } from '../services/useWalletFees';
import type { FeeChoice, FeeQuote } from '../wallet/feePolicy';
import { useStyles } from './themeContext';

export type FeeControlsModel = {
  choice: FeeChoice; state: FeeState; select: (choice: FeeChoice) => void; refresh: () => void;
};

export function describeFee(t: Translator, quote: FeeQuote): string {
  return t('fees.rate', { mode: t(quote.mode === 'auto' ? 'fees.auto' : 'fees.manual'), rate: quote.rate.toString() });
}

const layout = StyleSheet.create({
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  option: { flexBasis: 115, flexGrow: 1, minHeight: 44, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 10 },
});

export function FeeControls({ t, model, disabled }: { t: Translator; model: FeeControlsModel; disabled: boolean }) {
  const styles = useStyles();
  const { choice, state } = model;
  return (
    <View style={styles.recipientCard}>
      <Text style={styles.label}>{t('fees.title')}</Text>
      <View style={layout.choices} accessibilityRole="radiogroup" accessibilityLabel={t('fees.title')}>
        {(['auto', 'manual'] as const).map((mode) => {
          const selected = choice.mode === mode;
          const label = t(mode === 'auto' ? 'fees.auto' : 'fees.manual');
          return (
            <TouchableOpacity key={mode} accessibilityRole="radio" accessibilityLabel={label}
              accessibilityState={{ checked: selected, disabled }} disabled={disabled}
              style={[styles.addRecipientButton, layout.option, disabled && styles.scanButtonDisabled]}
              onPress={() => {
                if (selected) return;
                Keyboard.dismiss();
                model.select(mode === 'auto' ? { mode } : { mode, input: state.kind === 'ready' ? state.quote.rate.toString() : '' });
              }}>
              <Text style={styles.addRecipientText}>{selected ? '✓ ' : ''}{label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {choice.mode === 'manual' ? <>
        <Text style={styles.helper}>{t('fees.rateLabel')}</Text>
        <TextInput value={choice.input} editable={!disabled} accessibilityLabel={t('fees.rateLabel')}
          style={styles.input} keyboardType="number-pad" returnKeyType="done" onSubmitEditing={Keyboard.dismiss}
          onChangeText={(input) => model.select({ mode: 'manual', input })} />
        <Text style={styles.helper}>{t('fees.hint')}</Text>
      </> : null}
      <Text accessibilityLiveRegion="polite" style={state.kind === 'error' ? styles.settingsWarning : styles.helper}>
        {state.kind === 'ready' ? describeFee(t, state.quote) : state.kind === 'loading' ? t('fees.loading') : t(`fees.${state.issue}`)}
      </Text>
      {state.kind === 'error' && state.issue !== 'invalidManual' ? (
        <TouchableOpacity disabled={disabled} accessibilityRole="button" onPress={model.refresh} style={styles.addRecipientButton}>
          <Text style={styles.addRecipientText}>{t('actions.retry')}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}
