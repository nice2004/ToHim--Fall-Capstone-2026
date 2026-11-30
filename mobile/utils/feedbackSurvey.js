import { Alert, Linking } from 'react-native';

/**
 * The app feedback survey (a Google Form). Paste its share link here.
 * While it is empty, the "Share feedback" links stay hidden.
 */
export const FEEDBACK_SURVEY_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLSepK1gFiS4sgrfSsIXZo03hm77RBo_yWL0H-45lFQcCHY9HCw/viewform';

export const hasFeedbackSurvey = () => FEEDBACK_SURVEY_URL.length > 0;

export async function openFeedbackSurvey() {
  try {
    await Linking.openURL(FEEDBACK_SURVEY_URL);
  } catch {
    Alert.alert('Could not open the survey', `Please visit ${FEEDBACK_SURVEY_URL}`);
  }
}
